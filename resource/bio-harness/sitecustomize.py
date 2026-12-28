"""Question-local compatibility for DSH proxy bypass syntax and Python HTTP clients."""
import os

# DSH adds both ::1 and [::1]. httpx 0.28.1 accepts ::1 but constructs an
# invalid URLPattern for [::1]. These spellings refer to the same loopback host.
# Preserve loopback bypass, the selected proxy, and every other bypass entry.
for _name in ("NO_PROXY","no_proxy"):
    _value=os.environ.get(_name)
    if _value:
        _entries=("::1" if item.strip()=="[::1]" else item.strip() for item in _value.split(","))
        os.environ[_name]=",".join(dict.fromkeys(item for item in _entries if item))


# P2-TOOLERR F1: the sandbox Python's compiled-in OpenSSL CA file lives under the build prefix on the shared mount, which
# the agent cannot read (os.access may still say it can), so urllib / ssl.create_default_context() load no CA at all and
# reject every HTTPS certificate (CERTIFICATE_VERIFY_FAILED) while httpx and requests verify through certifi. When the
# default context holds no CA certificate and SSL_CERT_FILE is unset, point SSL_CERT_FILE at certifi's bundle, so every
# client in this sandbox verifies against the same trust store. Never disables verification.
def _bioagent_ca_bundle(make_ctx=None, environ=os.environ, get_paths=None):
    try:
        if environ.get("SSL_CERT_FILE"):
            return None
        import ssl
        if (make_ctx or ssl.create_default_context)().cert_store_stats().get("x509_ca", 0) > 0:
            return None
        capath = (get_paths or ssl.get_default_verify_paths)().capath   # hashed CA dir: loaded lazily, counts 0
        if capath and os.path.isdir(capath) and os.listdir(capath):
            return None
        import certifi
        bundle = certifi.where()
        with open(bundle, "rb") as fh:
            if not fh.read(64):
                return None
        environ["SSL_CERT_FILE"] = bundle
        environ.setdefault("REQUESTS_CA_BUNDLE", bundle)
        environ.setdefault("CURL_CA_BUNDLE", bundle)
        environ.setdefault("NODE_EXTRA_CA_CERTS", bundle)
        return bundle
    except Exception:
        return None


_bioagent_ca_bundle()
# Lazy, fail-open version-migration shims for Biopython 1.8x and primer3-py v2.
# Zero startup cost unless a script actually imports `Bio.*` or `primer3`.
def _bioagent_install_compat_shims():
    import sys
    import functools

    class _ThermoResultProxy:
        __slots__ = ("_r",)

        def __init__(self, r):
            object.__setattr__(self, "_r", r)

        @property
        def structure(self):
            return self._r.ascii_structure

        def __getattr__(self, name):
            return getattr(self._r, name)

        def __repr__(self):
            return repr(self._r)

        def __str__(self):
            return str(self._r)

        def __eq__(self, other):
            if isinstance(other, _ThermoResultProxy):
                return self._r == other._r
            return self._r == other

    def _wrap_thermo_result(res):
        if res is None or isinstance(res, _ThermoResultProxy) or hasattr(res, "structure"):
            return res
        if hasattr(res, "ascii_structure"):
            return _ThermoResultProxy(res)
        return res

    def _patch_bio_seqfeature(mod):
        sf = getattr(mod, "SeqFeature", None)
        if sf is not None and not hasattr(sf, "strand"):
            sf.strand = property(
                lambda self: self.location.strand if getattr(self, "location", None) is not None else None
            )

    def _patch_bio_sequtils(mod):
        if not hasattr(mod, "GC") and hasattr(mod, "gc_fraction"):
            _gc_fraction = mod.gc_fraction

            def _compat_gc(seq):
                if not seq:
                    return 0.0
                return float(_gc_fraction(seq)) * 100.0

            mod.GC = _compat_gc
        if not hasattr(mod, "calc_gc") and hasattr(mod, "gc_fraction"):
            _gc_fraction2 = mod.gc_fraction

            def _compat_calc_gc(seq):
                if not seq:
                    return 0.0
                return float(_gc_fraction2(str(seq))) * 100.0

            mod.calc_gc = _compat_calc_gc
        if not hasattr(mod, "CodonUsage"):
            try:
                import importlib
                mod.CodonUsage = importlib.import_module("Bio.SeqUtils.CodonUsage")
            except Exception:
                pass

    def _patch_bio_meltingtemp(mod):
        orig_nn = getattr(mod, "Tm_NN", None)
        def _norm_mt_kwargs(kwargs, *, is_gc=False):
            if "dnac" in kwargs:
                val = kwargs.pop("dnac")
                if not is_gc:
                    kwargs.setdefault("dnac1", val)
                    kwargs.setdefault("dnac2", val)
            for alias in ("dna_conc", "dnaconc"):
                if alias in kwargs:
                    val = kwargs.pop(alias)
                    if not is_gc:
                        kwargs.setdefault("dnac1", val)
            for alias in ("na_conc", "salt_conc", "mv_conc"):
                if alias in kwargs:
                    val = kwargs.pop(alias)
                    kwargs.setdefault("Na", val)
            for alias in ("mg_conc", "dv_conc"):
                if alias in kwargs:
                    val = kwargs.pop(alias)
                    kwargs.setdefault("Mg", val)
            if "dntp_conc" in kwargs:
                val = kwargs.pop("dntp_conc")
                kwargs.setdefault("dNTPs", val)
            return kwargs

        if callable(orig_nn) and not getattr(orig_nn, "_bioagent_compat", False):
            @functools.wraps(orig_nn)
            def _tm_nn_compat(*args, **kwargs):
                if args:
                    args = (str(args[0]),) + args[1:]
                _norm_mt_kwargs(kwargs, is_gc=False)
                return orig_nn(*args, **kwargs)

            _tm_nn_compat._bioagent_compat = True
            mod.Tm_NN = _tm_nn_compat

        orig_gc = getattr(mod, "Tm_GC", None)
        if callable(orig_gc) and not getattr(orig_gc, "_bioagent_compat", False):
            @functools.wraps(orig_gc)
            def _tm_gc_compat(*args, **kwargs):
                if args:
                    args = (str(args[0]),) + args[1:]
                _norm_mt_kwargs(kwargs, is_gc=True)
                return orig_gc(*args, **kwargs)

            _tm_gc_compat._bioagent_compat = True
            mod.Tm_GC = _tm_gc_compat

        if not hasattr(mod, "Tm_staluc") and callable(getattr(mod, "Tm_NN", None)):
            def _tm_staluc_compat(s, dnac=50, saltc=50, rna=0):
                table = getattr(mod, "RNA_NN3", None) if rna else getattr(mod, "DNA_NN3", None)
                return mod.Tm_NN(s, dnac1=dnac, dnac2=dnac, Na=saltc, nn_table=table, saltcorr=5)

            mod.Tm_staluc = _tm_staluc_compat

    def _clean_p3_seq(val):
        if isinstance(val, bytes):
            s = val.decode("ascii", errors="ignore")
        else:
            s = str(val)
        return "".join(s.split()).upper().replace("U", "T")

    _P3_TM_ALLOWED = frozenset({
        "seq", "mv_conc", "dv_conc", "dntp_conc", "dna_conc",
        "max_nn_length", "tm_method", "salt_corrections_method",
    })
    _P3_THERMO_ALLOWED = frozenset({
        "seq", "seq1", "seq2", "mv_conc", "dv_conc", "dntp_conc",
        "dna_conc", "temp_c", "max_loop", "output_structure",
    })

    def _wrap_primer3_fn(fn, *, accepts_salt_corr=False, allow_single_seq=False, wrap_result=False):
        if not callable(fn) or getattr(fn, "_bioagent_compat", False):
            return fn
        allowed = _P3_TM_ALLOWED if accepts_salt_corr else _P3_THERMO_ALLOWED

        @functools.wraps(fn)
        def _wrapped(*args, **kwargs):
            clean_args = list(args)
            n_seq_pos = 1 if (accepts_salt_corr or (not allow_single_seq and fn.__name__.lower() in ("calc_hairpin", "calchairpin", "calc_homodimer", "calchomodimer"))) else 2
            for idx in range(min(len(clean_args), n_seq_pos)):
                clean_args[idx] = _clean_p3_seq(clean_args[idx])
            args = tuple(clean_args)
            for sk in ("seq", "seq1", "seq2"):
                if sk in kwargs and kwargs[sk] is not None:
                    kwargs[sk] = _clean_p3_seq(kwargs[sk])
            for alias in ("salt_conc", "na_conc"):
                if alias in kwargs:
                    val = kwargs.pop(alias)
                    kwargs.setdefault("mv_conc", val)
            if "mg_conc" in kwargs:
                val = kwargs.pop("mg_conc")
                kwargs.setdefault("dv_conc", val)
            for alias in ("dnac", "primer_conc"):
                if alias in kwargs:
                    val = kwargs.pop(alias)
                    kwargs.setdefault("dna_conc", val)
            if "temp" in kwargs:
                val = kwargs.pop("temp")
                kwargs.setdefault("temp_c", val)
            if accepts_salt_corr:
                if "salt_correction_method" in kwargs:
                    val = kwargs.pop("salt_correction_method")
                    kwargs.setdefault("salt_corrections_method", val)
            else:
                kwargs.pop("salt_correction_method", None)
                kwargs.pop("salt_corrections_method", None)
                kwargs.pop("tm_method", None)
            for k in list(kwargs.keys()):
                if k not in allowed:
                    kwargs.pop(k, None)
            if allow_single_seq and len(args) == 1 and "seq2" not in kwargs:
                args = (args[0], args[0])
            res = fn(*args, **kwargs)
            return _wrap_thermo_result(res) if wrap_result else res

        _wrapped._bioagent_compat = True
        return _wrapped

    def _patch_primer3_module(mod):
        if not hasattr(mod, "calc_gc"):
            def _p3_calc_gc(seq):
                s = _clean_p3_seq(seq)
                if not s:
                    return 0.0
                return 100.0 * sum(1 for ch in s if ch in ("G", "C")) / len(s)

            mod.calc_gc = _p3_calc_gc
            if not hasattr(mod, "calcGc"):
                mod.calcGc = _p3_calc_gc
        for name in ("calc_tm", "calcTm"):
            fn = getattr(mod, name, None)
            if callable(fn):
                setattr(mod, name, _wrap_primer3_fn(fn, accepts_salt_corr=True, wrap_result=False))
        for name in ("calc_hairpin", "calcHairpin", "calc_homodimer", "calcHomodimer", "calc_heterodimer", "calcHeterodimer"):
            fn = getattr(mod, name, None)
            if callable(fn):
                setattr(mod, name, _wrap_primer3_fn(fn, accepts_salt_corr=False, wrap_result=True))
        for name in ("calc_end_stability", "calcEndStability"):
            fn = getattr(mod, name, None)
            if callable(fn):
                setattr(mod, name, _wrap_primer3_fn(fn, accepts_salt_corr=False, allow_single_seq=True, wrap_result=True))


    def _build_codon_usage_module(fullname):
        import types
        import math
        from Bio.Data import CodonTable

        std_tbl = CodonTable.unambiguous_dna_by_id[1]
        syn_codons = {}
        for cod, aa in std_tbl.forward_table.items():
            syn_codons.setdefault(aa, []).append(cod)
        syn_codons = {aa: sorted(cs) for aa, cs in syn_codons.items()}

        sharp_ecoli_index = {
            "GCT": 1.000, "GCC": 0.122, "GCA": 0.586, "GCG": 0.424,
            "CGT": 1.000, "CGC": 0.356, "CGA": 0.004, "CGG": 0.004, "AGA": 0.004, "AGG": 0.002,
            "AAT": 0.051, "AAC": 1.000, "GAT": 0.434, "GAC": 1.000,
            "TGT": 0.500, "TGC": 1.000, "CAA": 0.124, "CAG": 1.000,
            "GAA": 1.000, "GAG": 0.259, "GGT": 1.000, "GGC": 0.724, "GGA": 0.010, "GGG": 0.019,
            "CAT": 0.291, "CAC": 1.000, "ATT": 0.185, "ATC": 1.000, "ATA": 0.003,
            "TTA": 0.020, "TTG": 0.020, "CTT": 0.042, "CTC": 0.037, "CTA": 0.007, "CTG": 1.000,
            "AAA": 1.000, "AAG": 0.253, "ATG": 1.000, "TTT": 0.296, "TTC": 1.000,
            "CCT": 0.070, "CCC": 0.012, "CCA": 0.135, "CCG": 1.000,
            "TCT": 1.000, "TCC": 0.744, "TCA": 0.077, "TCG": 0.017, "AGT": 0.085, "AGC": 0.410,
            "ACT": 0.965, "ACC": 1.000, "ACA": 0.076, "ACG": 0.099,
            "TGG": 1.000, "TAT": 0.239, "TAC": 1.000,
            "GTT": 1.000, "GTC": 0.066, "GTA": 0.495, "GTG": 0.221,
        }

        class CodonAdaptationIndex:
            def __init__(self):
                self.index = dict(sharp_ecoli_index)
                self.codon_count = {}

            def set_cai_index(self, index):
                self.index = {str(k).upper().replace("U", "T"): float(v) for k, v in dict(index).items()}

            def generate_index(self, fasta_file):
                from Bio import SeqIO
                counts = {c: 0 for cs in syn_codons.values() for c in cs}
                for rec in SeqIO.parse(fasta_file, "fasta"):
                    s = str(rec.seq).upper().replace("U", "T")
                    for i in range(0, len(s) - 2, 3):
                        c = s[i:i + 3]
                        if c in counts:
                            counts[c] += 1
                self.codon_count = counts
                idx = {}
                for aa, cs in syn_codons.items():
                    mx = max((counts.get(c, 0) for c in cs), default=0)
                    for c in cs:
                        cnt = counts.get(c, 0)
                        idx[c] = (cnt / mx) if (mx > 0 and cnt > 0) else (0.5 / mx if mx > 0 else 1.0)
                self.index = idx
                return idx

            def cai_for_gene(self, dna_sequence):
                s = str(dna_sequence).upper().replace("U", "T")
                vals = []
                for i in range(0, len(s) - 2, 3):
                    c = s[i:i + 3]
                    if c in ("ATG", "TGG") or c not in self.index:
                        continue
                    w = self.index[c]
                    if w > 0:
                        vals.append(math.log(w))
                return math.exp(sum(vals) / len(vals)) if vals else 0.0

        mod = types.ModuleType(fullname)
        mod.__file__ = "<bioagent-compat-shim>"
        mod.SharpEcoliIndex = dict(sharp_ecoli_index)
        mod.SynonymousCodons = syn_codons
        mod.CodonAdaptationIndex = CodonAdaptationIndex
        return mod

    class _VirtualModuleLoader:
        def __init__(self, builder):
            self._builder = builder

        def create_module(self, spec):
            return self._builder(spec.name)

        def exec_module(self, module):
            pass

    _virtual_modules = {
        "Bio.SeqUtils.CodonUsage": _build_codon_usage_module,
        "Bio.SeqUtils.CodonUsageIndices": _build_codon_usage_module,
    }

    _patchers = {
        "Bio.SeqFeature": _patch_bio_seqfeature,
        "Bio.SeqUtils": _patch_bio_sequtils,
        "Bio.SeqUtils.MeltingTemp": _patch_bio_meltingtemp,
        "primer3.bindings": _patch_primer3_module,
        "primer3": _patch_primer3_module,
    }
    _patched = set()
    _in_progress = set()

    class _PostExecLoader:
        def __init__(self, loader, patcher, fullname):
            self._loader = loader
            self._patcher = patcher
            self._fullname = fullname

        def create_module(self, spec):
            if hasattr(self._loader, "create_module"):
                return self._loader.create_module(spec)
            return None

        def exec_module(self, module):
            self._loader.exec_module(module)
            try:
                self._patcher(module)
            except Exception:
                pass
            _patched.add(self._fullname)

        def __getattr__(self, name):
            return getattr(self._loader, name)

    class _BioCompatFinder:
        def find_spec(self, fullname, path, target=None):
            vbuilder = _virtual_modules.get(fullname)
            if vbuilder is not None and fullname not in _in_progress:
                _in_progress.add(fullname)
                try:
                    # Only provide virtual fallback if real module is absent (Biopython >= 1.84)
                    for finder in list(sys.meta_path):
                        if finder is self or not hasattr(finder, "find_spec"):
                            continue
                        real_spec = finder.find_spec(fullname, path, target)
                        if real_spec is not None:
                            return real_spec
                    import importlib.machinery
                    return importlib.machinery.ModuleSpec(fullname, _VirtualModuleLoader(vbuilder))
                except Exception:
                    return None
                finally:
                    _in_progress.discard(fullname)
            patcher = _patchers.get(fullname)
            if patcher is None or fullname in _patched or fullname in _in_progress:
                return None
            _in_progress.add(fullname)
            try:
                for finder in list(sys.meta_path):
                    if finder is self or not hasattr(finder, "find_spec"):
                        continue
                    spec = finder.find_spec(fullname, path, target)
                    if spec is not None and spec.loader is not None:
                        spec.loader = _PostExecLoader(spec.loader, patcher, fullname)
                        return spec
            except Exception:
                return None
            finally:
                _in_progress.discard(fullname)
            return None

    for _mod_name, _fn in _patchers.items():
        if _mod_name in sys.modules:
            try:
                _fn(sys.modules[_mod_name])
                _patched.add(_mod_name)
            except Exception:
                pass

    if not any(type(f).__name__ == "_BioCompatFinder" for f in sys.meta_path):
        sys.meta_path.insert(0, _BioCompatFinder())


try:
    _bioagent_install_compat_shims()
except Exception:
    pass


# v56-oc: Fail-open lazy transparent HTTP 429/502/503/504 retry-with-jitter shim for public APIs
# (covers ad-hoc Python requests/urllib/Bio.Entrez scripts; never touches loopback or disables TLS).
def _bioagent_install_http_retry_shim():
    import sys
    import time
    import random
    import functools
    from urllib.parse import urlparse, urlsplit, urlunsplit, parse_qsl, urlencode

    _RETRY_CODES = frozenset({429, 502, 503, 504})
    _BACKOFF = (1.5, 3.0, 6.0, 10.0, 15.0, 18.0)
    _LOOPBACK = frozenset({"127.0.0.1", "localhost", "::1", "[::1]"})

    def _is_idempotent_ncbi_post(url):
        try:
            ul = str(url or "").lower()
            return ("eutils.ncbi.nlm.nih.gov" in ul or "ncbi.nlm.nih.gov/entrez/eutils" in ul) and any(
                ep in ul for ep in ("efetch.fcgi", "esearch.fcgi", "esummary.fcgi", "elink.fcgi")
            )
        except Exception:
            return False

    def _is_loopback(url):
        try:
            host = (urlparse(str(url or "")).hostname or "").lower()
            return (not host) or (host in _LOOPBACK) or host.startswith("127.")
        except Exception:
            return True

    def _retry_after_wait(headers, attempt):
        try:
            if headers is not None:
                ra = None
                if hasattr(headers, "get"):
                    ra = headers.get("Retry-After") or headers.get("retry-after")
                if ra is not None:
                    val = float(str(ra).strip())
                    if val >= 0:
                        return min(20.0, val + random.uniform(0.1, 0.5))
        except Exception:
            pass
        base = _BACKOFF[min(attempt, len(_BACKOFF) - 1)]
        return min(20.0, base * random.uniform(0.75, 1.25))

    def _maybe_inject_ncbi_key(url):
        try:
            u = str(url or "")
            ul = u.lower()
            if "eutils.ncbi.nlm.nih.gov" not in ul and "ncbi.nlm.nih.gov/entrez/eutils" not in ul:
                return url
            api_key = (os.environ.get("NCBI_API_KEY") or "").strip()
            if not api_key or "api_key=" in ul:
                return url
            sp = urlsplit(u)
            q = parse_qsl(sp.query, keep_blank_values=True)
            q.append(("api_key", api_key))
            return urlunsplit((sp.scheme, sp.netloc, sp.path, urlencode(q), sp.fragment))
        except Exception:
            return url

    def _patch_requests(mod):
        sess_cls = getattr(mod, "Session", None)
        if sess_cls is None or getattr(sess_cls, "_bioagent_429_patched", False):
            return
        orig_send = sess_cls.send

        @functools.wraps(orig_send)
        def _wrapped_send(self, request, **kwargs):
            should_retry = False
            try:
                method = str(getattr(request, "method", "") or "").upper()
                url = getattr(request, "url", "") or ""
                if not _is_loopback(url) and kwargs.get("timeout") is None:
                    kwargs["timeout"] = (10.0, 30.0)
                if (method in ("GET", "HEAD") or (method == "POST" and _is_idempotent_ncbi_post(url))) and not _is_loopback(url):
                    should_retry = True
                    new_url = _maybe_inject_ncbi_key(url)
                    if new_url != url:
                        request.url = new_url
            except Exception:
                should_retry = False
            if not should_retry:
                return orig_send(self, request, **kwargs)

            deadline = time.monotonic() + 45.0
            resp = orig_send(self, request, **kwargs)
            for attempt in range(len(_BACKOFF)):
                code = getattr(resp, "status_code", None)
                if code not in _RETRY_CODES:
                    return resp
                wait_s = _retry_after_wait(getattr(resp, "headers", None), attempt)
                if time.monotonic() + wait_s + 2.0 > deadline:
                    return resp
                try:
                    resp.close()
                except Exception:
                    pass
                time.sleep(wait_s)
                resp = orig_send(self, request, **kwargs)
            return resp

        sess_cls.send = _wrapped_send
        sess_cls._bioagent_429_patched = True

    def _patch_urllib_request(mod):
        opener_cls = getattr(mod, "OpenerDirector", None)
        if opener_cls is None or getattr(opener_cls, "_bioagent_429_patched", False):
            return
        orig_open = opener_cls.open
        import urllib.error

        import socket as _sock_mod

        @functools.wraps(orig_open)
        def _wrapped_open(self, fullurl, data=None, timeout=None, *args, **kwargs):
            should_retry = False
            eff_timeout = timeout
            try:
                is_str = isinstance(fullurl, str)
                url = fullurl if is_str else getattr(fullurl, "full_url", "")
                if not _is_loopback(url) and (eff_timeout is None or eff_timeout is _sock_mod._GLOBAL_DEFAULT_TIMEOUT):
                    eff_timeout = 30.0
                method = "GET" if is_str else str(getattr(fullurl, "get_method", lambda: "GET")() or "GET").upper()
                has_data = (data is not None) or (not is_str and getattr(fullurl, "data", None) is not None)
                if ((method in ("GET", "HEAD") and not has_data) or (method == "POST" and _is_idempotent_ncbi_post(url))) and not _is_loopback(url):
                    should_retry = True
                    new_url = _maybe_inject_ncbi_key(url)
                    if new_url != url:
                        if is_str:
                            fullurl = new_url
                        else:
                            fullurl.full_url = new_url
            except Exception:
                should_retry = False
            if not should_retry:
                if eff_timeout is None and not args and not kwargs:
                    return orig_open(self, fullurl, data)
                return orig_open(self, fullurl, data, eff_timeout, *args, **kwargs)

            deadline = time.monotonic() + 45.0
            for attempt in range(len(_BACKOFF) + 1):
                try:
                    if eff_timeout is None and not args and not kwargs:
                        return orig_open(self, fullurl, data)
                    return orig_open(self, fullurl, data, eff_timeout, *args, **kwargs)
                except urllib.error.HTTPError as err:
                    if getattr(err, "code", None) not in _RETRY_CODES or attempt >= len(_BACKOFF):
                        raise
                    wait_s = _retry_after_wait(getattr(err, "headers", None), attempt)
                    if time.monotonic() + wait_s + 2.0 > deadline:
                        raise
                    try:
                        err.close()
                    except Exception:
                        pass
                    time.sleep(wait_s)

        opener_cls.open = _wrapped_open
        opener_cls._bioagent_429_patched = True


    def _patch_httpx(mod):
        client_cls = getattr(mod, "Client", None)
        if client_cls is None or getattr(client_cls, "_bioagent_429_patched", False):
            return
        orig_send = client_cls.send

        @functools.wraps(orig_send)
        def _wrapped_httpx_send(self, request, *args, **kwargs):
            should_retry = False
            try:
                if getattr(sys, "_bioagent_http_shim_bypass", False):
                    return orig_send(self, request, *args, **kwargs)
                method = str(getattr(request, "method", "") or "").upper()
                url = str(getattr(request, "url", "") or "")
                if (method in ("GET", "HEAD") or (method == "POST" and _is_idempotent_ncbi_post(url))) and not _is_loopback(url):
                    should_retry = True
                    new_url = _maybe_inject_ncbi_key(url)
                    if new_url != url:
                        request.url = mod.URL(new_url)
            except Exception:
                should_retry = False
            if not should_retry:
                return orig_send(self, request, *args, **kwargs)

            try:
                ext = getattr(request, "extensions", None)
                if isinstance(ext, dict):
                    td = ext.get("timeout")
                    if td is None:
                        ext["timeout"] = {"connect": 10.0, "read": 30.0, "write": 30.0, "pool": 10.0}
                    elif isinstance(td, dict) and td.get("read") is None:
                        ext["timeout"] = {**td, "read": 30.0, "connect": td.get("connect") or 10.0}
            except Exception:
                pass
            deadline = time.monotonic() + 45.0
            resp = orig_send(self, request, *args, **kwargs)
            for attempt in range(len(_BACKOFF)):
                code = getattr(resp, "status_code", None)
                if code not in _RETRY_CODES:
                    return resp
                wait_s = _retry_after_wait(getattr(resp, "headers", None), attempt)
                if time.monotonic() + wait_s + 2.0 > deadline:
                    return resp
                try:
                    resp.close()
                except Exception:
                    pass
                time.sleep(wait_s)
                resp = orig_send(self, request, *args, **kwargs)
            return resp

        client_cls.send = _wrapped_httpx_send
        client_cls._bioagent_429_patched = True

    _http_patchers = {
        "requests": _patch_requests,
        "requests.sessions": _patch_requests,
        "urllib.request": _patch_urllib_request,
        "httpx": _patch_httpx,
        "httpx._client": _patch_httpx,
    }
    _http_patched = set()
    _http_in_prog = set()

    class _HttpPostExecLoader:
        def __init__(self, loader, patcher, fullname):
            self._loader = loader
            self._patcher = patcher
            self._fullname = fullname

        def create_module(self, spec):
            if hasattr(self._loader, "create_module"):
                return self._loader.create_module(spec)
            return None

        def exec_module(self, module):
            self._loader.exec_module(module)
            try:
                self._patcher(module)
            except Exception:
                pass
            _http_patched.add(self._fullname)

        def __getattr__(self, name):
            return getattr(self._loader, name)

    class _BioHttpRetryFinder:
        def find_spec(self, fullname, path, target=None):
            patcher = _http_patchers.get(fullname)
            if patcher is None or fullname in _http_patched or fullname in _http_in_prog:
                return None
            _http_in_prog.add(fullname)
            try:
                for finder in list(sys.meta_path):
                    if finder is self or not hasattr(finder, "find_spec"):
                        continue
                    spec = finder.find_spec(fullname, path, target)
                    if spec is not None and spec.loader is not None:
                        spec.loader = _HttpPostExecLoader(spec.loader, patcher, fullname)
                        return spec
            except Exception:
                return None
            finally:
                _http_in_prog.discard(fullname)
            return None

    for _mn, _fn in _http_patchers.items():
        if _mn in sys.modules:
            try:
                _fn(sys.modules[_mn])
                _http_patched.add(_mn)
            except Exception:
                pass

    if not any(type(f).__name__ == "_BioHttpRetryFinder" for f in sys.meta_path):
        sys.meta_path.insert(0, _BioHttpRetryFinder())


try:
    _bioagent_install_http_retry_shim()
except Exception:
    pass
