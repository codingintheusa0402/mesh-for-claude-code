#!/usr/bin/env python3
"""A stand-in for Claude Code's input box, for send tests on a throwaway tmux socket (never the live server).

It draws what the senders look for (the same marks Claude Code uses): a full-width rule, the prompt line
'\u276f' + no-break space + the typed text (a dim hint when empty), another rule. Bracketed paste is on, so a
tmux paste-buffer -p arrives as one paste. Every submitted message (Enter on a non-empty box) is appended to the
log as one JSON line {"k": "submit", "text": ...}; other key events are logged too, so a test can check that a
message arrived exactly once and byte for byte.

Options:
  --log FILE           where to write the events (required)
  --transcript FILE    write every submitted message as a transcript line too
  --settle-ms N        an Enter within N ms after a paste ends is dropped (Claude Code needs a moment after a big paste)
  --choice             start with a pick-one question on screen (a permission dialog: digits or Enter pick an option)
  --draft TEXT         start with this text typed in the box (unsent)
  --say TEXT           print this line in the conversation above the box
  --list MAIN,NAME     the list of background agents under the box: a filled mark on the open one, e.g. "on,helper" = main is open,
                       "off,helper" = the helper is open and the box talks to it
  --hint TEXT          another dim hint in the empty box
  --view-ms N          start in a detail view without an input box, where single keys act ("x" stops the work); it closes after N ms (0 = never)
Behaviour that mirrors Claude Code: Tab, Esc and Ctrl+C are keys, not text; inside a paste everything is text and
CR becomes LF; a paste over 800 characters or 3 lines shows as "[Pasted text #n +N lines]" until it is sent.
"""
import json
import os
import select
import sys
import termios
import time
import tty

A = sys.argv[1:]
def opt(name, d=None):
    return A[A.index(name) + 1] if name in A else d
LOG = opt('--log')
TRANSCRIPT = opt('--transcript')
SETTLE = float(opt('--settle-ms', '0')) / 1000.0
RULE = '\u2500' * 60
NBSP = '\u00a0'

buf = opt('--draft', '') or ''       # the box: full text (pastes included)
shown = []                           # display pieces: ('t', text) typed, ('p', n, text) a collapsed paste
if buf:
    shown.append(('t', buf))
choice = '--choice' in A
VIEW = float(opt('--view-ms')) / 1000.0 if '--view-ms' in A else None
T0 = time.time()
at = 0
OPTS = ['Yes', "Yes, and don't ask again for this command", 'No, and tell Claude what to do differently (esc)']
paste_n = 0
paste_end = 0.0
history = []


def log(**k):
    k['t'] = round(time.time(), 3)
    with open(LOG, 'a', encoding='utf-8') as f:
        f.write(json.dumps(k, ensure_ascii=False) + '\n')


def view():
    return VIEW is not None and (VIEW == 0 or time.time() - T0 < VIEW)


def display_text():
    out = ''
    for p in shown:
        out += p[1] if p[0] == 't' else '[Pasted text #%d +%d lines]' % (p[1], p[2].count('\n') + 1)
    return out


def draw():
    o = ['\x1b[H\x1b[2J']
    if view():
        o.append('  \u256d' + '\u2500' * 40 + '\u256e\r\n  \u2502  \u23fa build:8 Notes   7m30s\r\n  \u2570' + '\u2500' * 40 + '\u256f\r\n  x to stop \u00b7 p to pause \u00b7 esc to close\r\n')
        sys.stdout.write(''.join(o))
        sys.stdout.flush()
        return
    if '--say' in A:
        o.append(opt('--say') + '\r\n')
    for h in history[-6:]:
        o.append('> ' + h[:60].replace('\n', ' ') + '\r\n')
    if choice:
        o.append('Bash command\r\n\r\n  rm -rf build\r\n  Remove the build folder\r\n\r\nDo you want to proceed?\r\n')
        for i, t in enumerate(OPTS):
            o.append(('\u276f ' if i == at else '  ') + '%d. %s\r\n' % (i + 1, t))
    else:
        o.append(RULE + '\r\n')
        d = display_text()
        if not d:
            o.append('\u276f' + NBSP + '\x1b[2m' + (opt('--hint') or 'Try "fix lint errors"') + '\x1b[0m\r\n')
        else:
            lines = d.split('\n')
            o.append('\u276f' + NBSP + lines[0][:150] + '\r\n')
            for l in lines[1:4]:
                o.append('  ' + l[:150] + '\r\n')
        o.append(RULE + '\r\n')
        if '--list' in A:
            m, name = opt('--list').split(',')
            o.append('  %s main\r\n  %s %s  waiting on 1 shell\r\n' % (('\u23fa', '\u25ef', name) if m == 'on' else ('\u25ef', '\u23fa', name)))
    sys.stdout.write(''.join(o))
    sys.stdout.flush()


def submit():
    global buf, shown
    if not buf:
        return
    log(k='submit', text=buf)
    if TRANSCRIPT:
        t = time.time()
        with open(TRANSCRIPT, 'a', encoding='utf-8') as f:
            f.write(json.dumps({'type': 'user', 'timestamp': time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(t)) + '.%03dZ' % (t % 1 * 1000), 'message': {'role': 'user', 'content': buf}}, ensure_ascii=False, separators=(',', ':')) + '\n')
    history.append(buf)
    buf = ''
    shown = []


def typed(ch):
    global buf
    buf += ch
    if shown and shown[-1][0] == 't':
        shown[-1] = ('t', shown[-1][1] + ch)
    else:
        shown.append(('t', ch))


def pick(n):
    global choice
    log(k='choice', pick=n, label=OPTS[n] if isinstance(n, int) else n)
    choice = False


def main():
    global buf, shown, at, paste_n, paste_end, choice
    fd = sys.stdin.fileno()
    old = termios.tcgetattr(fd)
    tty.setraw(fd)
    sys.stdout.write('\x1b[?2004h')
    log(k='start', pid=os.getpid())
    draw()
    pend = b''
    in_paste = False
    pbuf = ''
    try:
        while True:
            r, _, _ = select.select([fd], [], [], 0.2 if VIEW else 0.5)
            if not r:
                if VIEW:
                    draw()
                continue
            data = os.read(fd, 65536)
            if not data:
                break
            with open(LOG + '.raw', 'ab') as f:
                f.write(data)
            if view():
                log(k='view-key', what=data.decode('utf-8', 'replace')[:80])      # a real view would act on these
                continue
            pend += data
            # decode only whole UTF-8 characters
            cut = len(pend)
            while cut > 0 and cut > len(pend) - 4 and (pend[cut - 1] & 0xC0) == 0x80:
                cut -= 1
            if cut > 0 and pend[cut - 1] >= 0xC0:
                cut -= 1
            s, pend = pend[:cut].decode('utf-8', 'replace'), pend[cut:]
            i = 0
            while i < len(s):
                if in_paste:
                    j = s.find('\x1b[201~', i)
                    if j < 0:
                        pbuf += s[i:]
                        i = len(s)
                        break
                    pbuf += s[i:j]
                    i = j + 6
                    in_paste = False
                    text = pbuf.replace('\r\n', '\n').replace('\r', '\n')
                    pbuf = ''
                    if choice:
                        log(k='ignored', what='paste in choice', n=len(text))
                        continue
                    buf += text
                    if len(text) > 800 or text.count('\n') > 2:
                        paste_n += 1
                        shown.append(('p', paste_n, text))
                    else:
                        typed_text = text
                        if shown and shown[-1][0] == 't':
                            shown[-1] = ('t', shown[-1][1] + typed_text)
                        else:
                            shown.append(('t', typed_text))
                    paste_end = time.time()
                    continue
                c = s[i]
                if s.startswith('\x1b[200~', i):
                    in_paste = True
                    i += 6
                    continue
                if c == '\x1b':
                    m = s[i:i + 3]
                    if m in ('\x1b[A', '\x1b[B'):
                        if choice:
                            at = max(0, at - 1) if m == '\x1b[A' else min(len(OPTS) - 1, at + 1)
                        i += 3
                        continue
                    if m in ('\x1b[F', '\x1bOF', '\x1b[H', '\x1b[C', '\x1b[D'):
                        i += 3
                        continue
                    if s.startswith('\x1b[1;', i) or s.startswith('\x1b[4~', i) or s.startswith('\x1b[3~', i):
                        k = i + 2
                        while k < len(s) and not s[k].isalpha() and s[k] != '~':
                            k += 1
                        i = k + 1
                        continue
                    log(k='key', key='escape')
                    if choice:
                        pick('esc')
                    i += 1
                    continue
                i += 1
                if choice:
                    if c in '123':
                        pick(int(c) - 1)
                    elif c in '\r\n':
                        pick(at)
                    else:
                        log(k='ignored', what='key in choice', ch=c)
                    continue
                if c in '\r\n':
                    if SETTLE and time.time() - paste_end < SETTLE:
                        log(k='key', key='enter-dropped')
                        continue
                    submit()
                elif c == '\t':
                    log(k='key', key='tab')
                elif c == '\x03':
                    log(k='key', key='ctrl-c', dropped=buf)
                    buf = ''
                    shown = []
                elif c == '\x15':
                    # Ctrl+U: delete back to the start of the current line
                    k = buf.rfind('\n')
                    buf = buf[:k + 1] if k >= 0 else ''
                    shown = [('t', buf)] if buf else []
                elif c in '\x7f\x08':
                    if buf.endswith('\n') or not buf:
                        buf = buf[:-1]
                    else:
                        buf = buf[:-1]
                    shown = [('t', buf)] if buf else []
                elif ord(c) < 32:
                    log(k='key', key='ctrl-%d' % ord(c))
                else:
                    typed(c)
            draw()
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old)


if __name__ == '__main__':
    main()
