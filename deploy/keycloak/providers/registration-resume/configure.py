import urllib.parse

def configure_flow(admin,p,source):
 flows=p+'/authentication/flows'
 alias='innoscale-registration'
 encode=lambda value:urllib.parse.quote(value,safe='')
 admin(flows+'/'+encode(source)+'/copy',{'newName':alias},'POST')
 target=flows+'/'+encode(alias)
 executions=admin(target+'/executions')
 creation=next(e for e in executions if e.get('providerId')=='registration-user-creation')
 subflow=next(e for e in executions if e.get('authenticationFlow') and e['index']==0)
 admin(flows+'/'+encode(subflow['displayName'])+'/executions/execution',{'provider':'innoscale-resume-registration'},'POST')
 executions=admin(target+'/executions')
 custom=next(e for e in executions if e.get('providerId')=='innoscale-resume-registration')
 custom['requirement']='REQUIRED'
 admin(target+'/executions',custom,'PUT')
 admin(p+'/authentication/executions/'+creation['id'],None,'DELETE')
 for _ in range(len(executions)):
  current=next(e for e in admin(target+'/executions') if e['id']==custom['id'])
  if current['index']==0: break
  admin(p+'/authentication/executions/'+custom['id']+'/raise-priority',None,'POST')
 else: raise RuntimeError('Could not prioritize registration action')
 admin(p,{'registrationFlow':alias},'PUT')
 return alias