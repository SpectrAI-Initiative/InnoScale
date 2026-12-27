"""Reproduce a preview in a bare object store. No checkout, hooks, or source scripts."""
import hashlib, io, json, os, re, subprocess, sys, tempfile
from pathlib import Path

URL='https://github.com/SpectrAI-Initiative/InnoScale.git'
ANCHOR='de2c06b4d4c0470314476f7aded660a4b92581a6'
class PreviewError(ValueError): pass

def expect(ok,detail):
    if not ok: raise PreviewError(detail)

def validate(base,inputs):
    expect(isinstance(inputs,list) and len(inputs)<=50,'无效的预览来源')
    refs=[base]
    for step in inputs:
        expect(isinstance(step,list) and len(step)>=2 and
               ((step[0]=='branch' and len(step)==2) or (step[0]=='pr' and len(step)==3)),'不支持的来源')
        refs.extend(step[1:])
    expect(all(isinstance(v,str) and re.fullmatch('[0-9a-f]{40}',v) for v in refs),'需要完整提交号')
    return refs

def git(repo,*args,data=None,index=None,allow=False,timeout=90):
    env=dict(PATH=os.environ['PATH'],GIT_DIR=str(repo.resolve()),GIT_CONFIG_NOSYSTEM='1',
             GIT_CONFIG_GLOBAL=os.devnull,GIT_TERMINAL_PROMPT='0',GIT_NO_REPLACE_OBJECTS='1',
             GIT_ALLOW_PROTOCOL='https',LC_ALL='C')
    for kind in ('AUTHOR','COMMITTER'):
        env.update({'GIT_'+kind+'_NAME':'Preview','GIT_'+kind+'_EMAIL':'ci@example.invalid',
                    'GIT_'+kind+'_DATE':'2000-01-01T00:00:00Z'})
    if index:env['GIT_INDEX_FILE']=str(index)
    result=subprocess.run(['git','-c','core.hooksPath=/dev/null','-c','gc.auto=0','-c','core.quotePath=false',
                           '-c','http.version=HTTP/1.1',*args],env=env,cwd=index.parent if index else None,input=data,stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE,timeout=timeout)
    if allow:return result
    expect(result.returncode==0,'Git 操作失败 '+args[0])
    return result.stdout

def fetch(repo,base,inputs):
    refs=validate(base,inputs)
    repo.mkdir(parents=True,exist_ok=True)
    if not (repo/'HEAD').is_file():git(repo,'init','--bare','-q')
    missing=[v for v in dict.fromkeys([ANCHOR,*refs]) if git(repo,'cat-file','-e',v+'^{commit}',allow=True).returncode]
    if missing:
        git(repo,'fetch','--quiet','--no-tags','--no-recurse-submodules',URL,*missing,timeout=360)
    for sha in set([ANCHOR,*refs]):
        expect(git(repo,'cat-file','-t',sha).strip()==b'commit','来源不是提交')

def text(data):
    return data.decode('utf8','replace').strip()

def compose(repo,base,inputs):
    validate(base,inputs)
    tip=base
    with tempfile.TemporaryDirectory() as tmp:
        idx=Path(tmp)/'index'
        for i,step in enumerate(inputs,1):
            head=step[1]
            parents=['-p',tip]
            error=f'第 {i} 项合并冲突，'
            if step[0]=='branch':
                res=git(repo,'merge-tree','--write-tree','--name-only','-z',tip,head,allow=True)
                tree,_,files=res.stdout.partition(b'\0')
                expect(res.returncode==0,error+(text(files.split(b'\0\0')[0]).replace('\0','、') or '缺少共同历史')[:380])
                parents+=['-p',head]
            else:
                bases=git(repo,'merge-base','--all',step[2],head).splitlines()
                expect(len(bases)==1,'PR 共同祖先不唯一，请改选完整分支')
                patch=git(repo,'diff','--no-ext-diff','--no-textconv','--full-index','--binary','--no-renames',text(bases[0]),head)
                expect(patch,'PR 没有改动')
                git(repo,'read-tree',tip,index=idx)
                res=git(repo,'apply','--cached','--3way','--whitespace=nowarn','-',index=idx,data=patch,allow=True)
                if res.returncode:
                    files=text(git(repo,'diff','--cached','--name-only','--diff-filter=U',tip,index=idx))
                    if not files:files=text(git(repo,'diff','--name-only',text(bases[0]),head))
                    raise PreviewError(error+files.replace('\n','、')[:350]+'。可改选完整分支')
                tree=git(repo,'write-tree',index=idx)
            tip=text(git(repo,'commit-tree',text(tree),*parents,'-m','preview'))
    return text(git(repo,'rev-parse',tip+'^{tree}'))

# Read raw objects instead of expanding archive substitutions, smudge filters or symlinks.
def export(repo,tree,dest):
    entries=[]
    total=0
    for row in git(repo,'ls-tree','-rlz',tree).split(b'\0'):
        if not row:continue
        info,raw=row.split(b'\t',1)
        mode,kind,oid,size=info.split()
        path=Path(raw.decode())
        expect(mode in (b'100644',b'100755') and kind==b'blob' and not path.is_absolute() and
               '..' not in path.parts and '.git' not in path.parts,'不支持链接、子模块或异常文件名')
        total+=int(size)
        expect(total<=200*1024*1024 and len(entries)<20000,'来源超出构建限额')
        if path.parts[0]!='.github':entries.append((path,mode,oid))
    buf=io.BytesIO(git(repo,'cat-file','--batch',data=b''.join(x[2]+b'\n' for x in entries)))
    for path,mode,oid in entries:
        got,kind,size=buf.readline().split()
        data=buf.read(int(size))
        expect(got==oid and kind==b'blob' and buf.read(1)==b'\n' and
               hashlib.sha1(b'blob '+size+b'\0'+data).hexdigest().encode()==oid,'文件校验失败')
        out=dest/path
        out.parent.mkdir(exist_ok=True,parents=True)
        with out.open('xb') as f:f.write(data)
        out.chmod(0o755 if mode==b'100755' else 0o644)

def compatible(repo,tree):
    for path in ('apps/web/Dockerfile','apps/api/Dockerfile','apps/web/package.json','apps/api/package.json','drizzle/meta/_journal.json'):
        expect(not git(repo,'cat-file','-e',tree+':'+path,allow=True).returncode,'构建结构不兼容，缺少 '+path)
    for path in ('package.json','apps/web/package.json','apps/api/package.json'):
        before=git(repo,'show',ANCHOR+':'+path)
        candidate=git(repo,'show',tree+':'+path)
        expect(json.loads(before).get('scripts')==json.loads(candidate).get('scripts'),'构建或启动脚本变更需要专项审核 '+path)
    # PR 149 only adds exclusions for bio-harness eval_only data. Pin both
    # reviewed files, including mode, so any further edits require review.
    approved = {
        b'100644 blob b7d17cae01c6f813e0258ed5054aa6cdc5120223\t.dockerignore\n',
        b'100644 blob 67fe42319b716e971f258b932129f7a4fbe5bf00\t.dockerignore\n',
    }
    expect(git(repo,'ls-tree',tree,'--','.dockerignore') in approved,
           '构建文件变更需要专项审核 .dockerignore')
    for path in ('apps/web/Dockerfile','apps/api/Dockerfile'):
        expect(not git(repo,'diff','--name-only',ANCHOR,tree,'--',path),'构建文件变更需要专项审核 '+path)

if __name__=='__main__':
    spec=json.loads(Path(sys.argv[1]).read_bytes())
    with tempfile.TemporaryDirectory() as tmp:
        obj=Path(tmp)/'objects.git'
        fetch(obj,spec['base'],spec['inputs'])
        tree=compose(obj,spec['base'],spec['inputs'])
        expect(tree==spec['tree'],'代码树与申请不一致')
        compatible(obj,tree)
        export(obj,tree,Path(sys.argv[2]))
        print('Verified preview tree',tree)
