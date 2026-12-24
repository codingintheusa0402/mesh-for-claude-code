// The exam of a fresh session: fixed questions carry their own answer, and facts are graded, not sources. No model, no network.
const fs = require('fs'), os = require('os'), path = require('path');
const { extraFor, examPrompt, gradePrompt, appealPrompt, plain } = require('../session-refresh.js').exam;
let ok = 0, bad = 0; const t = (n, c) => { c ? ok++ : bad++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const p = examPrompt({ verify: 'Ask about the loop.', hand: 'H'.repeat(70000) });
t('the wish of the settings is in the prompt', p.includes('Ask about the loop.'));
t('it never expects "not stated"', /Never expect "it is not stated"/.test(p));
t('the handoff is cut at 60,000 characters', p.split('H'.repeat(60000)).length === 2 && !p.includes('H'.repeat(60001)));
const q = examPrompt({ hand: 'x' });
t('without extras no empty talk', !/undefined|null/.test(q) && /Return ONLY JSON/.test(q));
t('with a card one question is about a hard rule', /One question must ask about one of the hard rules/.test(examPrompt({ cardRules: 'RULE-X', rbh: '~/r.md', hand: 'x' })) && examPrompt({ cardRules: 'RULE-X', rbh: '~/r.md', hand: 'x' }).includes('RULE-X'));
const g = gradePrompt([{ q: 'What stays on?', expect: 'Remote Control' }], 'A'.repeat(30000));
t('only what was asked is expected and graded', /holds only what its question asks for/.test(p) && /did not ask for do not count/.test(g));
t('sources are not graded', /does not matter which file or rule number/.test(g) && /only a wrong fact is wrong/.test(g));
t('question, expected fact and the answer (cut) are there', g.includes('1. What stays on?') && g.includes('expected: Remote Control') && g.includes('A'.repeat(20000)) && !g.includes('A'.repeat(20001)));
const ap = appealPrompt([{ n: 3, q: 'Who is told?', why: 'key says A only' }], 'the answers', 'S'.repeat(95000));
t('the appeal gets question, objection, answers and the text (cut)', ap.includes('3. Who is told?') && ap.includes('objection: key says A only') && ap.includes('the answers') && ap.includes('S'.repeat(90000)) && !ap.includes('S'.repeat(90001)));
t('a quote is compared by its words only', plain('**Urgent** → room A,\n only (긴급)!') === 'urgent room a only 긴급');
console.log(`${ok} ok, ${bad} failed`); process.exit(bad ? 1 : 0);
