#!/usr/bin/env python3
"""crew: let one Claude Code session work with teammates on other models.

The lead agent (you) asks "mates" (OpenAI Codex CLI, Google Antigravity CLI, another Claude) questions or small
jobs in the same folder; each mate keeps its own conversation per session and the answer comes back to the lead.

  crew.py ask <mate> [--engine codex|agy|claude] [--model M] [--effort E] [--write] [--timeout S]
                     [--task-file F | text...]
  crew.py panel "<question>" --mates gpt,gemini      same question in parallel, read-only
  crew.py list | reset <mate> | status | models <engine>

Python 3 standard library only. Prompts go over stdin or argv arrays, never through a shell.
"""
import argparse, fcntl, hashlib, json, os, re, shutil, signal, subprocess, sys, threading, time

VERSION = '1.0'
DEFAULT_TIMEOUT = 900
INLINE_MAX = 6000          # longer answers go to a file
LOG_TEXT_MAX = 20000
PROMPT_ARGV_MAX = 100000   # agy takes the prompt as an argument

# name -> (engine, default model or None)
BUILTIN = {'gpt': ('codex', None), 'gemini': ('agy', None), 'claude': ('claude', 'sonnet')}
ENGINES = ('codex', 'agy', 'claude')
BIN = {'codex': 'codex', 'agy': 'agy', 'claude': 'claude'}
LOGIN_HINT = {'codex': 'run: codex login', 'agy': 'run: agy login', 'claude': 'run: claude auth login'}
CLAUDE_READ_TOOLS = 'Read,Grep,Glob'
CLAUDE_WRITE_TOOLS = 'Read,Grep,Glob,Edit,Write'


class CrewError(Exception):
    def __init__(self, msg, code=1):
        super().__init__(msg)
        self.code = code


# ---------------------------------------------------------------- paths, config, state
def home():
    return os.path.expanduser('~')


def root():
    return os.path.join(home(), '.mesh', 'crew')


def ensure_dir(p):
    os.makedirs(p, mode=0o700, exist_ok=True)
    try:
        os.chmod(p, 0o700)
    except OSError:
        pass


def secure_open(path, mode='a'):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | (os.O_APPEND if mode == 'a' else os.O_TRUNC), 0o600)
    try:
        os.fchmod(fd, 0o600)
    except OSError:
        pass
    return os.fdopen(fd, 'w', encoding='utf-8')


def session_id(arg):
    for v in (arg, os.environ.get('CREW_SESSION'), os.environ.get('CLAUDE_CODE_SESSION_ID'), os.environ.get('MESH_SESSION_ID')):
        if v and v.strip():
            return re.sub(r'[^A-Za-z0-9_.-]', '_', v.strip())[:80]
    return 'default'


def session_dir(sid):
    d = os.path.join(root(), sid)
    ensure_dir(root())
    ensure_dir(d)
    return d


def tilde(p):
    return os.path.expanduser(str(p))


def real(p):
    return os.path.realpath(tilde(p))


def read_json(path):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def blocked_paths():
    """crewBlocked from mesh.local.json (next to the app, or MESH_LOCAL_JSON) plus ~/.mesh/crew/config.json."""
    out = []
    here = os.path.dirname(os.path.abspath(__file__))
    cands = [os.environ.get('MESH_LOCAL_JSON'), os.path.join(os.path.dirname(here), 'mesh.local.json')]
    for c in cands:
        if c:
            d = read_json(c)
            if isinstance(d, dict) and isinstance(d.get('crewBlocked'), list):
                out += d['crewBlocked']
    d = read_json(os.path.join(root(), 'config.json'))
    if isinstance(d, dict) and isinstance(d.get('crewBlocked'), list):
        out += d['crewBlocked']
    return [real(p) for p in out if isinstance(p, str) and p.strip()]


# never readable by a mate that sends its context to another company (codex, agy), whatever folder it starts in
DENY_DEFAULT = ['~/.ssh', '~/.aws', '~/.gnupg', '~/.config', '~/.netrc', '~/.claude', '~/.claude.json', '~/Library/Keychains',
                '~/Library/Application Support/Google/Chrome', '~/Library/Messages', '~/Library/Mail']


def deny_read():
    """Paths outside mates may not open: crewBlocked + crewDenyRead (same two config places) + DENY_DEFAULT."""
    out = blocked_paths()
    here = os.path.dirname(os.path.abspath(__file__))
    for c in (os.environ.get('MESH_LOCAL_JSON'), os.path.join(os.path.dirname(here), 'mesh.local.json'), os.path.join(root(), 'config.json')):
        d = read_json(c) if c else None
        if isinstance(d, dict) and isinstance(d.get('crewDenyRead'), list):
            out += [real(x) for x in d['crewDenyRead'] if isinstance(x, str) and x.strip()]
    out += [real(x) for x in DENY_DEFAULT]
    return sorted(set(out))


def codex_profile(cwd, write):
    """Codex's own permission profile: read everything except deny_read(), write only the folder (with --write)."""
    fs = {':root': 'read'}
    if write:
        fs[cwd] = 'write'
    for d in deny_read():
        fs[d] = 'deny'
    body = ','.join('%s=%s' % (json.dumps(k, ensure_ascii=False), json.dumps(v)) for k, v in fs.items())
    return ['-c', 'default_permissions="crew"', '-c', 'permissions.crew.filesystem={%s}' % body]


def seatbelt(cmd):
    """macOS: run a CLI that has no read rules of its own (agy) under sandbox-exec with deny_read() closed."""
    if sys.platform != 'darwin' or not os.path.exists('/usr/bin/sandbox-exec'):
        return cmd
    q = lambda x: '"' + x.replace('\\', '\\\\').replace('"', '\\"') + '"'
    rules = ' '.join('(subpath %s)' % q(d) for d in deny_read())
    return ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny file-read* file-write* %s)' % rules] + cmd


def is_blocked(cwd):
    c = real(cwd)
    for b in blocked_paths():
        if c == b or c.startswith(b.rstrip(os.sep) + os.sep):
            return b
    return None


class Locked:
    """flock on a file for the life of the with-block."""
    def __init__(self, path, wait=True):
        self.path, self.wait, self.fd = path, wait, None

    def __enter__(self):
        ensure_dir(os.path.dirname(self.path))
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | (0 if self.wait else fcntl.LOCK_NB))
        except OSError:
            os.close(self.fd)
            self.fd = None
            raise CrewError('busy', 1)
        return self

    def __exit__(self, *a):
        if self.fd is not None:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_UN)
            finally:
                os.close(self.fd)


def load_state(sd):
    d = read_json(os.path.join(sd, 'state.json'))
    if not isinstance(d, dict) or not isinstance(d.get('mates'), dict):
        d = {'mates': {}}
    return d


def update_mate(sd, name, fn):
    """Read-modify-write one mate entry under a lock (parallel panels)."""
    with Locked(os.path.join(sd, '.state.lock')):
        st = load_state(sd)
        m = st['mates'].get(name) or {}
        fn(m)
        st['mates'][name] = m
        tmp = os.path.join(sd, 'state.json.tmp%d' % os.getpid())
        with secure_open(tmp, 'w') as f:
            json.dump(st, f, indent=1)
        os.replace(tmp, os.path.join(sd, 'state.json'))
        os.chmod(os.path.join(sd, 'state.json'), 0o600)


def log(sd, rec):
    with Locked(os.path.join(sd, '.log.lock')):
        with secure_open(os.path.join(sd, 'log.jsonl'), 'a') as f:
            f.write(json.dumps(rec, ensure_ascii=False) + '\n')


def now_iso():
    return time.strftime('%Y-%m-%dT%H:%M:%S%z')


# ---------------------------------------------------------------- engines
def child_env():
    env = {k: v for k, v in os.environ.items() if not (k.startswith('CLAUDE_CODE_') or k == 'CLAUDECODE')}
    env['CREW_DEPTH'] = '1'
    return env


def which(engine):
    return shutil.which(BIN[engine])


FRAME = ('You are a teammate of another coding agent (the lead) working in this folder: {cwd}\n'
         '{mode}\n'
         'Answer the question below directly and concisely. The lead will check your answer before acting on it.\n\n')


def framed(prompt, cwd, write):
    mode = ('You may edit files in this folder if the task needs it.' if write
            else 'This is read-only: do not change any file; describe changes instead.')
    return FRAME.format(cwd=cwd, mode=mode) + prompt


def find_key(obj, keys):
    """first string/value under any of keys, searching nested dicts/lists."""
    if isinstance(obj, dict):
        for k in keys:
            if k in obj and obj[k] not in (None, ''):
                return obj[k]
        for v in obj.values():
            r = find_key(v, keys)
            if r not in (None, ''):
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = find_key(v, keys)
            if r not in (None, ''):
                return r
    return None


def build_codex(prompt, a):
    base = [which('codex')]
    eff = ['-c', 'model_reasoning_effort="%s"' % a['effort']] if a['effort'] else []
    mod = ['-m', a['model']] if a['model'] else []
    perm = codex_profile(a['cwd'], a['write'])
    if a['conv']:
        cmd = base + ['exec', 'resume', '--json', '--skip-git-repo-check'] + perm + mod + eff + [a['conv'], '-']
    else:
        cmd = base + ['exec', '--json', '--skip-git-repo-check', '-C', a['cwd']] + perm + mod + eff + ['-']
    return cmd, prompt


def parse_codex(out):
    text, conv, tok, err = None, None, None, None
    for line in out.splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if not isinstance(e, dict):
            continue
        t = e.get('type', '')
        if t == 'thread.started' and e.get('thread_id'):
            conv = e['thread_id']
        elif t == 'item.completed' and isinstance(e.get('item'), dict):
            it = e['item']
            if it.get('type') in ('agent_message', 'assistant_message') and it.get('text'):
                text = it['text']
        elif t == 'turn.completed' and isinstance(e.get('usage'), dict):
            u = e['usage']
            tok = (tok or 0) + int(u.get('input_tokens') or 0) + int(u.get('output_tokens') or 0)
        elif t in ('error', 'turn.failed'):
            err = find_key(e, ['message']) or err
    return text, conv, tok, err


def build_agy(prompt, a):
    cmd = [which('agy'), '-p', prompt, '--output-format', 'json', '--mode', 'accept-edits' if a['write'] else 'plan']
    if a['model']:
        cmd += ['--model', a['model']]
    if a['effort']:
        cmd += ['--effort', a['effort']]
    if a['conv']:
        cmd += ['--conversation', a['conv']]
    if len(prompt.encode('utf-8')) > PROMPT_ARGV_MAX:
        raise CrewError('prompt too long for agy (%d bytes, max %d); put the details in a file in the folder and name its path in the question' % (len(prompt.encode()), PROMPT_ARGV_MAX))
    return seatbelt(cmd), None


def parse_agy(out):
    s = out.strip()
    try:
        d = json.loads(s)
    except ValueError:
        # maybe several JSON lines; use the last parsable object
        d = None
        for line in reversed(s.splitlines()):
            try:
                d = json.loads(line)
                break
            except ValueError:
                continue
    if d is None:
        if RE_AUTH.search(s):
            return None, None, None, None
        return (s or None), None, None, None
    text = find_key(d, ['response', 'result', 'text', 'output', 'answer', 'content', 'message'])
    if isinstance(text, (dict, list)):
        text = json.dumps(text, ensure_ascii=False)
    conv = find_key(d, ['conversation_id', 'conversationId', 'conversation', 'session_id', 'sessionId'])
    if isinstance(conv, (dict, list)):
        conv = None
    tok = None
    u = find_key(d, ['usage', 'tokens', 'token_usage'])
    if isinstance(u, dict):
        tok = sum(v for v in u.values() if isinstance(v, int)) or None
    elif isinstance(u, int):
        tok = u
    err = None
    if d.get('is_error') or d.get('error'):
        err = find_key(d, ['error', 'message', 'result']) if isinstance(d, dict) else None
        if not isinstance(err, str):
            err = json.dumps(err)[:300]
    return (text if text is None else str(text)), (str(conv) if conv else None), tok, err


def build_claude(prompt, a):
    cmd = [which('claude'), '-p', '--output-format', 'json', '--model', a['model'] or 'sonnet']
    if a['effort']:
        cmd += ['--effort', a['effort']]
    if a['write']:
        cmd += ['--tools', CLAUDE_WRITE_TOOLS, '--permission-mode', 'acceptEdits']
    else:
        cmd += ['--tools', CLAUDE_READ_TOOLS, '--permission-mode', 'default']
    if a['conv']:
        cmd += ['--resume', a['conv']]
    return cmd, prompt


def parse_claude(out):
    try:
        d = json.loads(out.strip())
    except ValueError:
        return None, None, None, None
    if isinstance(d, list):   # stream-style array: take the result event
        d = next((e for e in reversed(d) if isinstance(e, dict) and e.get('type') == 'result'), {})
    if not isinstance(d, dict):
        return None, None, None, None
    u = d.get('usage') if isinstance(d.get('usage'), dict) else {}
    tok = sum(int(u.get(k) or 0) for k in ('input_tokens', 'output_tokens')) or None
    err = d.get('result') if d.get('is_error') else None
    return (None if d.get('is_error') else d.get('result')), d.get('session_id'), tok, err or (d.get('error') if isinstance(d.get('error'), str) else None)


ADAPTERS = {'codex': (build_codex, parse_codex), 'agy': (build_agy, parse_agy), 'claude': (build_claude, parse_claude)}

RE_LIMIT = re.compile(r'usage limit|rate.?limit|quota|too many requests|\b429\b|limit reached|credits? (?:exhausted|depleted)', re.I)
RE_AUTH = re.compile(r'not (?:logged|signed) in|please (?:log|sign) in|log ?in required|sign.?in required|authentication required|unauthorized|\b401\b|invalid api key|run /login|no credentials', re.I)


def classify(engine, code, out, err_text, parsed_err, text):
    """Plain, actionable message for a failed run, else None."""
    blob = '\n'.join(x for x in (parsed_err, err_text, out if code else '', (out if not text else '')) if x)
    if RE_AUTH.search(blob):
        return '%s is not signed in (%s)' % (engine, LOGIN_HINT[engine])
    if RE_LIMIT.search(blob):
        return '%s: usage limit reached; try again later or use another mate' % engine
    if code:
        tail = (parsed_err or err_text or out or '').strip().splitlines()
        return '%s exited with code %s%s' % (engine, code, (': ' + tail[-1][:300]) if tail else '')
    if parsed_err:
        return '%s reported an error: %s' % (engine, str(parsed_err)[:300])
    if not text:
        return '%s returned no answer' % engine
    return None


def run_process(cmd, stdin_text, cwd, timeout):
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, cwd=cwd, env=child_env(), start_new_session=True, text=True, encoding='utf-8', errors='replace')
    try:
        out, err = p.communicate(stdin_text, timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        p.communicate()
        raise CrewError('timeout after %ss (the mate was stopped); raise --timeout or ask something smaller' % timeout)
    return p.returncode, out or '', err or ''


# ---------------------------------------------------------------- ask
def resolve_mate(name, engine_arg, model_arg, st):
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,32}', name):
        raise CrewError('mate name must be letters, digits, - or _ (max 32)', 2)
    known = st['mates'].get(name) or {}
    eng, mod = (BUILTIN.get(name) or (None, None))
    eng = engine_arg or eng or known.get('engine')
    if not eng:
        raise CrewError('unknown mate "%s": built-ins are gpt, gemini, claude; for another name add --engine codex|agy|claude' % name, 2)
    if eng not in ENGINES:
        raise CrewError('engine must be codex, agy or claude', 2)
    if name in BUILTIN and engine_arg and engine_arg != BUILTIN[name][0]:
        raise CrewError('"%s" is a built-in mate on %s; pick another name for a different engine' % (name, BUILTIN[name][0]), 2)
    model = model_arg or (known.get('model') if known.get('engine') == eng else None) or (mod if BUILTIN.get(name, (None,))[0] == eng else None)
    if eng == 'claude' and not model:
        model = 'sonnet'
    return eng, model


def ask_once(name, prompt, *, sid, cwd, engine=None, model=None, effort=None, write=False, timeout=DEFAULT_TIMEOUT):
    """Run one ask. Returns dict(text, status line fields). Raises CrewError."""
    if os.environ.get('CREW_DEPTH'):
        raise CrewError('crew is already running in this process chain; mates do not start mates')
    sd = session_dir(sid)
    cwd = real(cwd)
    if not os.path.isdir(cwd):
        raise CrewError('folder does not exist: %s' % cwd, 2)
    eng, mdl = resolve_mate(name, engine, model, load_state(sd))
    if eng != 'claude':
        b = is_blocked(cwd)
        if b:
            raise CrewError('refused: %s is in a blocked folder (%s). Only the claude mate may work here, because the text of this '
                            'ask would go to another company. Use: crew.py ask claude ...' % (cwd, b), 3)
    if not which(eng):
        raise CrewError('%s is not installed (command "%s" not found in PATH)' % (eng, BIN[eng]))
    if not prompt.strip():
        raise CrewError('empty question', 2)
    mate_lock = Locked(os.path.join(sd, '.mate-%s.lock' % name), wait=False)
    try:
        mate_lock.__enter__()
    except CrewError:
        raise CrewError('%s is busy with another ask in this session; wait for it or use another mate' % name)
    wlock = None
    try:
        if write:
            h = hashlib.sha1(cwd.encode()).hexdigest()[:16]
            ensure_dir(os.path.join(root(), 'locks'))
            wlock = Locked(os.path.join(root(), 'locks', h + '.lock'), wait=False)
            try:
                wlock.__enter__()
            except CrewError:
                wlock = None
                raise CrewError('another crew writer is already working in %s; one writer at a time per folder. Wait for it or ask read-only' % cwd)
        known = load_state(sd)['mates'].get(name) or {}
        conv = known.get('conv') if known.get('engine') == eng else None
        turns0 = known.get('turns', 0) if known.get('engine') == eng else 0
        a = {'conv': conv, 'model': mdl, 'effort': effort, 'write': write, 'cwd': cwd}
        build, parse = ADAPTERS[eng]
        full = prompt if conv else framed(prompt, cwd, write)
        cmd, stdin_text = build(full, a)

        def mark(m):
            m.update({'engine': eng, 'model': mdl, 'conv': conv, 'status': 'working', 'turns': turns0, 'lastAt': now_iso()})
        update_mate(sd, name, mark)
        log(sd, {'at': now_iso(), 'mate': name, 'engine': eng, 'model': mdl, 'dir': 'ask', 'text': prompt[:LOG_TEXT_MAX], 'ms': 0, 'tok': None})
        t0 = time.time()
        err_msg, text, new_conv, tok = None, None, conv, None
        try:
            code, out, errout = run_process(cmd, stdin_text, cwd, timeout)
            text, c2, tok, perr = parse(out)
            new_conv = c2 or conv
            err_msg = classify(eng, code, out, errout, perr, text)
        except CrewError as e:
            err_msg = str(e)
        except OSError as e:
            err_msg = '%s could not be started: %s' % (eng, e)
        ms = int((time.time() - t0) * 1000)
        if err_msg:
            update_mate(sd, name, lambda m: m.update({'status': 'error', 'lastAt': now_iso()}))
            log(sd, {'at': now_iso(), 'mate': name, 'engine': eng, 'model': mdl, 'dir': 'error', 'text': err_msg, 'ms': ms, 'tok': tok})
            raise CrewError(err_msg)
        text = text.strip()
        update_mate(sd, name, lambda m: m.update({'conv': new_conv, 'status': 'idle', 'turns': turns0 + 1, 'lastAt': now_iso()}))
        log(sd, {'at': now_iso(), 'mate': name, 'engine': eng, 'model': mdl, 'dir': 'reply', 'text': text[:LOG_TEXT_MAX], 'ms': ms, 'tok': tok})
        return {'mate': name, 'engine': eng, 'model': mdl, 'text': text, 'ms': ms, 'tok': tok, 'turns': turns0 + 1, 'sd': sd}
    finally:
        if wlock:
            wlock.__exit__()
        mate_lock.__exit__()


def render(r):
    """(body, status line). Long answers go to a file."""
    body = r['text']
    if len(body) > INLINE_MAX:
        od = os.path.join(r['sd'], 'out')
        ensure_dir(od)
        path = os.path.join(od, '%s-%s.md' % (r['mate'], time.strftime('%H%M%S')))
        with secure_open(path, 'w') as f:
            f.write(body + '\n')
        body = body[:800].rstrip() + '\n[... long answer: full text in %s]' % path
    st = '[crew] %s (%s%s) turn %d, %.1fs%s' % (r['mate'], r['engine'], ' ' + r['model'] if r['model'] else '', r['turns'], r['ms'] / 1000.0,
                                               ', %d tok' % r['tok'] if r['tok'] else '')
    return body, st


# ---------------------------------------------------------------- commands
def read_prompt(args):
    if args.task_file:
        try:
            with open(tilde(args.task_file), encoding='utf-8') as f:
                t = f.read()
        except OSError as e:
            raise CrewError('cannot read task file: %s' % e, 2)
        if args.text:
            t += '\n\n' + ' '.join(args.text)
        return t
    if args.text:
        return ' '.join(args.text)
    if not sys.stdin.isatty():
        return sys.stdin.read()
    raise CrewError('no question given (text, --task-file, or stdin)', 2)


def cmd_ask(args):
    sid = session_id(args.session)
    r = ask_once(args.mate, read_prompt(args), sid=sid, cwd=args.cwd or os.getcwd(), engine=args.engine, model=args.model,
                 effort=args.effort, write=args.write, timeout=args.timeout)
    body, st = render(r)
    print(body)
    print(st)
    return 0


def cmd_panel(args):
    sid = session_id(args.session)
    mates = [m.strip() for m in args.mates.split(',') if m.strip()]
    if len(mates) < 1:
        raise CrewError('--mates needs at least one mate, e.g. gpt,gemini', 2)
    prompt = args.question if args.question else read_prompt(argparse.Namespace(task_file=args.task_file, text=[]))
    res = {}

    def work(m):
        try:
            res[m] = ask_once(m, prompt, sid=sid, cwd=args.cwd or os.getcwd(), model=None, effort=args.effort, write=False, timeout=args.timeout)
        except CrewError as e:
            res[m] = e
    ts = [threading.Thread(target=work, args=(m,)) for m in mates]
    [t.start() for t in ts]
    [t.join() for t in ts]
    bad = 0
    for m in mates:
        r = res[m]
        print('=== %s ===' % m)
        if isinstance(r, CrewError):
            bad += 1
            print('ERROR: %s' % r)
        else:
            body, st = render(r)
            print(body)
            print(st)
        print()
    return 1 if bad else 0


def cmd_list(args):
    sid = session_id(args.session)
    st = load_state(session_dir(sid))
    names = list(BUILTIN) + [n for n in st['mates'] if n not in BUILTIN]
    print('session %s' % sid)
    for n in names:
        m = st['mates'].get(n) or {}
        eng = m.get('engine') or BUILTIN[n][0]
        print('%-10s %-7s %-14s %-8s turns=%s%s' % (n, eng, m.get('model') or (BUILTIN.get(n, (0, None))[1] or '-'), m.get('status') or 'new',
                                                    m.get('turns', 0), ' conv=yes' if m.get('conv') else ''))
    return 0


def cmd_reset(args):
    sid = session_id(args.session)
    sd = session_dir(sid)
    if args.mate not in BUILTIN and args.mate not in load_state(sd)['mates']:
        raise CrewError('unknown mate "%s"' % args.mate, 2)
    update_mate(sd, args.mate, lambda m: m.update({'conv': None, 'status': 'idle', 'turns': 0, 'lastAt': now_iso()}))
    print('[crew] %s reset: the next ask starts a fresh conversation' % args.mate)
    return 0


def quick(cmd, t=20):
    try:
        p = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, timeout=t, env=child_env())
        return p.returncode, p.stdout.decode('utf-8', 'replace')
    except (OSError, subprocess.SubprocessError):
        return None, ''


def signed_in(engine):
    """True/False/None. Only exit codes and a loggedIn flag are used; nothing else is shown."""
    b = which(engine)
    if not b:
        return None
    if engine == 'codex':
        rc, _ = quick([b, 'login', 'status'])
        return None if rc is None else rc == 0
    if engine == 'agy':
        rc, out = quick([b, 'models'])
        if rc is None:
            return None
        return rc == 0 and not RE_AUTH.search(out) and not re.search(r'sign in', out, re.I)
    rc, out = quick([b, 'auth', 'status'])
    if rc is None:
        return None
    try:
        return bool(json.loads(out).get('loggedIn'))
    except (ValueError, AttributeError):
        return rc == 0


def cmd_status(args):
    bad = 0
    for e in ENGINES:
        p = which(e)
        if not p:
            print('%-7s not installed' % e)
            bad += 1
            continue
        s = signed_in(e)
        word = {True: 'signed in', False: 'NOT signed in (%s)' % LOGIN_HINT[e], None: 'sign-in unknown'}[s]
        print('%-7s installed, %s' % (e, word))
        bad += 0 if s else 1
    blocked = blocked_paths()
    print('blocked folders (claude only): %d' % len(blocked))
    return 0


def cmd_models(args):
    e = args.engine
    if e not in ENGINES:
        raise CrewError('engine must be codex, agy or claude', 2)
    if e == 'claude':
        print('sonnet, opus, haiku (aliases) or a full model id; crew defaults to sonnet')
        return 0
    b = which(e)
    if not b:
        raise CrewError('%s is not installed' % e)
    if e == 'codex':
        rc, out = quick([b, 'debug', 'models'])
        try:
            names = [m.get('slug') for m in json.loads(out).get('models', []) if m.get('slug')]
        except ValueError:
            names = []
        if not names:
            raise CrewError('could not read the model list from codex')
        print('\n'.join(names))
        return 0
    rc, out = quick([b, 'models'])
    if rc != 0 or RE_AUTH.search(out) or re.search(r'sign in', out, re.I):
        raise CrewError('agy is not signed in (%s)' % LOGIN_HINT['agy'])
    print(out.strip())
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog='crew.py', description='Work with teammates on other models in this folder and session.')
    ap.add_argument('--session', help='session id (default: $CLAUDE_CODE_SESSION_ID)')
    ap.add_argument('--cwd', help='folder to work in (default: current)')
    sub = ap.add_subparsers(dest='cmd', required=True)
    a = sub.add_parser('ask', help='ask one mate')
    a.add_argument('mate')
    a.add_argument('--engine', choices=ENGINES)
    a.add_argument('--model')
    a.add_argument('--effort')
    a.add_argument('--write', action='store_true', help='allow edits (one writer per folder)')
    a.add_argument('--timeout', type=int, default=DEFAULT_TIMEOUT)
    a.add_argument('--task-file')
    a.add_argument('text', nargs='*')
    p = sub.add_parser('panel', help='same question to several mates in parallel, read-only')
    p.add_argument('question', nargs='?')
    p.add_argument('--mates', required=True)
    p.add_argument('--effort')
    p.add_argument('--timeout', type=int, default=DEFAULT_TIMEOUT)
    p.add_argument('--task-file')
    sub.add_parser('list', help='mates and their state')
    r = sub.add_parser('reset', help='forget a mate\'s conversation')
    r.add_argument('mate')
    sub.add_parser('status', help='which CLIs are installed and signed in')
    m = sub.add_parser('models', help='models of an engine')
    m.add_argument('engine')
    args = ap.parse_args(argv)
    # allow --session/--cwd after the subcommand too
    try:
        return {'ask': cmd_ask, 'panel': cmd_panel, 'list': cmd_list, 'reset': cmd_reset, 'status': cmd_status, 'models': cmd_models}[args.cmd](args)
    except CrewError as e:
        print('crew: %s' % e, file=sys.stderr)
        return e.code


if __name__ == '__main__':
    sys.exit(main())
