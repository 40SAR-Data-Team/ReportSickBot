// Calls the handler directly with fetch mocked to the dummy backend.
import { afterAll, beforeEach, expect, setSystemTime, test } from 'bun:test';
import handler from '../api/webhook.js';
import { expand, today as day } from '../src/dates.js';
import health, { resetHealthCache } from '../api/health.js';
import { ADMINS, APPT_DAY, MC_FROM, MC_TO, day as dayIn, TOMORROW, YESTERDAY, APPT_FLOW, ENV, MC_FLOW, SICK_FLOW, USER, adminTap, SUBMIT, adminText, doc, fakeBackend, groupText, photo, tap, text } from './fake.js';

const realFetch = globalThis.fetch;
let b;
beforeEach(() => {
  Object.assign(process.env, ENV, { KV_REST_API_URL: 'https://kv.dummy' });
  b = fakeBackend();
  globalThis.fetch = async (url, init) => Response.json(b.respond(String(url), JSON.parse(init.body)));
});
afterAll(() => { globalThis.fetch = realFetch; });

async function send(update, secret = ENV.WEBHOOK_SECRET) {
  let status;
  const res = { status(c) { status = c; return this; }, end() {} };
  await handler({ headers: { 'x-telegram-bot-api-secret-token': secret }, body: update }, res);
  return status;
}
const sendAll = async (updates) => { for (const u of updates) await send(u); };

/** Submission summaries sent to `admin` (not files, prompts or overviews). */
const posts = (admin) => b.toAdmin(admin).filter((c) => c.method === 'sendMessage' && /^\[For Admin\] (🤒|🏥|📄)/.test(c.text));
/** Buttons on `admin`'s n-th summary (default: latest). */
const keys = (admin, n = -1) => posts(admin).at(n).reply_markup.inline_keyboard[0];
const edits = (from = 0) => b.calls.slice(from).filter((c) => c.method === 'editMessageText' && ADMINS.includes(c.chat_id));
const approveSick = async (admin = ADMINS[0]) => { await sendAll(SICK_FLOW); await send(adminTap(admin, keys(admin)[0].callback_data)); };
/** MC_FLOW (first `n` steps) linked to the first open request offered. */
const linkedMc = async (n = MC_FLOW.length) => {
  await sendAll(MC_FLOW.slice(0, 3));
  await send(tap(lastToUser().reply_markup.inline_keyboard[0][0].callback_data));
  await sendAll(MC_FLOW.slice(3, n));
};
const lastToUser = () => b.calls.findLast((c) => c.chat_id === USER.id && c.method === 'sendMessage' && !c.text.startsWith('Reminder:')); // the reminder follows the approval's button message
/** The soldier's latest "Submitted ✅" summary message. */
const lastSummary = () => b.calls.findLast((c) => c.chat_id === USER.id && c.method === 'sendMessage' && c.text.endsWith('Submitted ✅'));
const EG = '6ad8500b1d0ae72f026cfa75';
/** MC_FLOW for a soldier with no saved profile. */
const FRESH_MC = [text('/start'), tap('rank:PTE'), text('Tan Ah Kow'), ...MC_FLOW.slice(2)];
/** The FormSG prompt sent after an MC is submitted. */
const FORM_Q = `Last step: complete the (<a href="https://go.gov.sg/medicalforms-40sar">40 SAR Report Sick Form</a>), then send the FormSG's Response ID here e.g. ${EG}`;
const summaryId = (needle) => b.calls.findLast((c) => c.chat_id === USER.id && c.text?.includes(needle) && c.text.endsWith('Submitted ✅')).result.message_id;

test('sick flow sends the request to every admin', async () => {
  await sendAll(SICK_FLOW);
  const [post] = b.toAdmin(ADMINS[0]);
  expect(b.toAdmin(ADMINS[1])[0].text).toBe(post.text);
  expect(post.method).toBe('sendMessage');
  expect(post.text).toStartWith('[For Admin] 🤒 REQUEST TO REPORT SICK');
  expect(post.text).toContain('PTE Tan Ah Kow');
  expect(post.text).toContain('Medical Condition: Fever and sore throat');
  expect(post.text).toContain('Clinic: Kranji Medical Centre');
  expect(post.text).toContain(`Time: ${day()} 0830`);
  expect(post.text).toContain("I will wait for my commander's approval");
  expect(post.text).toContain('@pte_tan');
  expect(post.reply_markup.inline_keyboard[0].map((k) => k.text)).toEqual(['✅ Approve', '❌ Reject']);
  expect(b.toUser().at(-1)).toContain('Submitted');
  expect(b.store.has('form:111')).toBe(false);
});

test('submit deletes the whole form thread and leaves one summary', async () => {
  const flow = [...SICK_FLOW.slice(0, 8), text('tomorrow'), ...SICK_FLOW.slice(8)];
  await sendAll(flow);
  const dels = b.calls.filter((c) => c.method === 'deleteMessages');
  expect(dels).toHaveLength(1);
  expect(dels[0].chat_id).toBe(USER.id);
  const bot = b.calls.filter((c) => c.chat_id === USER.id && c.method === 'sendMessage').slice(0, -1);
  const expected = [...flow.filter((u) => u.message).map((u) => u.message.message_id), ...bot.map((c) => c.result.message_id)];
  expect(dels[0].message_ids.toSorted()).toEqual(expected.toSorted());
  expect(b.toUser().at(-1)).toContain('REQUEST TO REPORT SICK');
  expect(b.toUser().at(-1)).toEndWith('Submitted ✅');
});

test('approve marks every admin copy, tells the soldier, offers the MC button', async () => {
  await sendAll(SICK_FLOW);
  const { callback_data } = keys(ADMINS[0], 0)[0];
  expect(keys(ADMINS[1], 0)[0].callback_data).toBe(callback_data);
  await send(adminTap(ADMINS[1], callback_data));
  const done = edits();
  expect(done.map((c) => [c.chat_id, c.message_id]))
    .toEqual(ADMINS.map((a) => [a, b.toAdmin(a)[0].result.message_id]));
  for (const e of done) {
    expect(e.text).toStartWith('[For Admin] 🤒 REQUEST TO REPORT SICK');
    expect(e.text).toContain('Medical Condition: Fever and sore throat');
    expect(e.text).toEndWith('\n\n✅ Approved by Admin B');
    expect(e.reply_markup.inline_keyboard[0]).toEqual([{ text: 'Added to BatSys?', callback_data: callback_data.replace('approve', 'batsys') }]);
  }
  expect(b.userEdit()).toEndWith('\n\n✅ Approved by Admin B');
  const summary = summaryId('REPORT SICK');
  expect(b.calls.findLast((c) => c.chat_id === USER.id && c.method === 'editMessageText').message_id).toBe(summary);
  const note = lastToUser();
  expect(note.text).toStartWith('✅ Approved by Admin B');
  expect(note.reply_to_message_id).toBe(summary);
  expect(note.reply_markup.inline_keyboard[0][0]).toMatchObject({ text: '📄 Send MC / Status', callback_data: callback_data.replace('approve', 'mcfor') });
  const after = b.calls.length;
  await send(adminTap(ADMINS[0], callback_data)); // second tap
  await send(adminTap(ADMINS[0], keys(ADMINS[0])[1].callback_data)); // late reject
  expect(b.calls.slice(after).map((c) => c.method)).toEqual(['answerCallbackQuery', 'answerCallbackQuery']);
});

test('after approval, Added to BatSys? is admin-only and ends the buttons', async () => {
  await sendAll(SICK_FLOW);
  const { callback_data } = keys(ADMINS[0], 0)[0];
  await send(adminTap(ADMINS[1], callback_data));
  const before = b.calls.length;
  await send(adminTap(ADMINS[0], callback_data.replace('approve', 'batsys')));
  for (const e of edits(before)) {
    expect(e.text).toEndWith('\n\n✅ Approved by Admin B\n✅ Added to BatSys by Admin A');
    expect(e.reply_markup).toBeUndefined();
  }
  expect(b.userEdit()).not.toContain('BatSys');
  expect(b.calls.slice(before).filter((c) => c.chat_id === USER.id && c.method === 'sendMessage')).toHaveLength(0);
});

test('non-admin cannot approve or reject', async () => {
  await sendAll(SICK_FLOW);
  await send(adminTap(USER.id, keys(ADMINS[0])[0].callback_data));
  await send(adminTap(USER.id, keys(ADMINS[0])[1].callback_data));
  expect(edits()).toHaveLength(0);
  expect(b.store.has('rej:111')).toBe(false);
});

test('reject with a reason updates every copy and tells the soldier', async () => {
  await sendAll(SICK_FLOW);
  await send(adminTap(ADMINS[0], keys(ADMINS[0])[1].callback_data));
  const prompt = b.toAdmin(ADMINS[0]).at(-1);
  expect(prompt.text).toBe('[For Admin] Reason for rejecting PTE Tan Ah Kow, sick request? Type it, or tap Skip.');
  expect(prompt.reply_parameters.message_id).toBe(7); // the tapped copy (adminTap's message)
  await send(adminText(ADMINS[0], 'Please see the MO in camp'));
  expect(edits().filter((e) => e.message_id !== prompt.result.message_id)
    .every((e) => e.text.endsWith('\n\n❌ Rejected by Admin A\nReason: Please see the MO in camp') && !e.reply_markup)).toBe(true);
  expect(edits().at(-1)).toMatchObject({ message_id: prompt.result.message_id, text: '[For Admin] ✔ Rejection sent' });
  expect(b.userEdit()).toEndWith('\n\n❌ Rejected by Admin A\nReason: Please see the MO in camp');
  expect(lastToUser().text).toBe('❌ Admin A has rejected your request.\nReason: Please see the MO in camp\n\nSend /start to submit a new request.');
  expect(b.store.has('grant:111')).toBe(false); // nothing to chain an MC to
  await send(adminText(ADMINS[0], 'hello')); // no longer pending: not taken as a reason
  expect(b.toAdmin(ADMINS[0]).at(-1).text).toBe('What is your Rank?');
});

test('reject Skip sends no reason; Cancel leaves the request open', async () => {
  await sendAll(SICK_FLOW);
  const [approve, reject] = keys(ADMINS[1]);
  await send(adminTap(ADMINS[1], reject.callback_data));
  const before = b.calls.length;
  await send(adminTap(ADMINS[1], `rejcancel:${reject.callback_data.slice(7)}`));
  expect(edits(before).map((e) => e.text)).toEqual(['[For Admin] Rejection cancelled.']);
  expect(b.store.has(`rej:${ADMINS[1]}`)).toBe(false);
  await send(adminTap(ADMINS[1], reject.callback_data));
  await send(adminTap(ADMINS[1], `rejskip:${reject.callback_data.slice(7)}`));
  expect(b.userEdit()).toEndWith('\n\n❌ Rejected by Admin B');
  expect(lastToUser().text).toBe('❌ Admin B has rejected your request.\n\nSend /start to submit a new request.');
  const after = b.calls.length;
  await send(adminTap(ADMINS[0], approve.callback_data));
  expect(b.calls.slice(after).map((c) => c.method)).toEqual(['answerCallbackQuery']);
});

test('reject loses to an approval made while the reason was being typed', async () => {
  await sendAll(SICK_FLOW);
  const [approve, reject] = keys(ADMINS[0]);
  await send(adminTap(ADMINS[0], reject.callback_data));
  await send(adminTap(ADMINS[1], approve.callback_data));
  const before = b.calls.length;
  await send(adminText(ADMINS[0], 'too late'));
  expect(b.calls.slice(before).map((c) => [c.method, c.text])).toEqual([['editMessageText', '[For Admin] Already approved by Admin B']]);
  expect(b.userEdit()).toEndWith('✅ Approved by Admin B');
});

test('MC threads under the approved request, then acknowledge, then BatSys tick', async () => {
  await approveSick();
  await linkedMc();
  await sendAll([photo(), SUBMIT]);
  for (const admin of ADMINS) {
    const [sick, mc] = posts(admin);
    expect(mc.text).toContain('📄 MC / STATUS\nPTE Tan Ah Kow\nFor: 🤒 ');
    expect(mc.text).toContain('sick request');
    expect(mc.reply_parameters).toEqual({ message_id: sick.result.message_id, allow_sending_without_reply: true });
    expect(mc.reply_markup.inline_keyboard[0].map((k) => k.text)).toEqual(['👍 Acknowledge']);
  }
  const mcSummary = lastSummary();
  expect(mcSummary.reply_parameters.message_id).toBe(summaryId('REPORT SICK'));
  expect(b.store.get('grant:111').size).toBe(0); // consumed
  const [seen] = keys(ADMINS[0]);
  const batsys = { callback_data: seen.callback_data.replace('seen:', 'batsys:') };

  let before = b.calls.length;
  await send(adminTap(ADMINS[1], seen.callback_data));
  expect(edits(before)).toHaveLength(2);
  for (const e of edits(before)) {
    expect(e.text).toEndWith('\n\n👍 Acknowledged by Admin B');
    expect(e.reply_markup.inline_keyboard[0].map((k) => k.text)).toEqual(['Added to BatSys?']);
  }
  expect(lastToUser()).toMatchObject({ text: '👍 Acknowledged by Admin B', reply_to_message_id: mcSummary.result.message_id });

  before = b.calls.length;
  await send(adminTap(ADMINS[0], batsys.callback_data));
  for (const e of edits(before)) {
    expect(e.text).toEndWith('\n\n👍 Acknowledged by Admin B\n✅ Added to BatSys by Admin A');
    expect(e.reply_markup).toBeUndefined();
  }
  expect(b.userEdit()).toContain('Reason / Status: Sprained ankle');
  expect(b.userEdit()).toEndWith('\n\n👍 Acknowledged by Admin B');
  expect(b.calls.slice(before).filter((c) => c.chat_id === USER.id)).toHaveLength(0); // BatSys is admin-only
  expect(b.calls.filter((c) => c.method === 'deleteMessage' && ADMINS.includes(c.chat_id))).toHaveLength(0); // file copies kept

  before = b.calls.length;
  await send(adminTap(ADMINS[0], seen.callback_data)); // already acknowledged
  expect(b.calls.slice(before).map((c) => c.method)).toEqual(['answerCallbackQuery']);
});

test('MC without any prior request goes straight to the questions, unlinked', async () => {
  await sendAll([text('/start'), tap('rank:CPL'), text('Lim Bee Hoon'), tap('type:mc')]);
  expect(b.toUser().at(-1)).toBe('What new status are you given / What is your reason for MC?');
  await sendAll([...MC_FLOW.slice(3), photo(), SUBMIT]);
  const [mc] = posts(ADMINS[0]);
  expect(mc.text).toContain('📄 MC / STATUS\nCPL Lim Bee Hoon\nFormSG Response ID: ⏳ Pending\nReason / Status: Sprained ankle');
  expect(mc.text).not.toContain('For:');
  expect(mc.reply_parameters).toBeUndefined();
  expect(b.store.has('grant:111')).toBe(false);
});

test('after an MC is submitted, the FormSG Response ID is asked and added to every copy', async () => {
  await sendAll([...FRESH_MC, photo(), SUBMIT]);
  for (const admin of ADMINS) expect(posts(admin)[0].text).toContain('FormSG Response ID: ⏳ Pending');
  const summary = lastSummary();
  expect(summary.text).toContain('FormSG Response ID: ⏳ Pending');
  expect(lastToUser()).toMatchObject({ text: FORM_Q, parse_mode: 'HTML' });
  expect(JSON.parse(b.store.get('form:111'))).toMatchObject({ step: 'formsg', after: expect.any(String) });
  const before = b.calls.length;
  await send(text('6AD8500B1D0AE72F026CFA75'));
  expect(edits(before)).toHaveLength(2);
  for (const e of edits(before)) {
    expect(e.text).toStartWith('[For Admin] 📄 MC / STATUS\nPTE Tan Ah Kow\nFormSG Response ID: 6AD8500B1D0AE72F026CFA75\nReason / Status:');
    expect(e.reply_markup.inline_keyboard[0].map((k) => k.text)).toEqual(['👍 Acknowledge']);
  }
  expect(b.userEdit()).toContain('FormSG Response ID: 6AD8500B1D0AE72F026CFA75');
  expect(b.userEdit()).toEndWith('\n\nSubmitted ✅');
  expect(lastToUser()).toMatchObject({ text: '✅ FormSG Response ID received. Thank you.', reply_parameters: { message_id: summary.result.message_id } });
  expect(b.store.has('form:111')).toBe(false);
  expect(b.calls.findLast((c) => c.method === 'deleteMessages').message_ids).toHaveLength(2); // prompt + ID
  await send(adminTap(ADMINS[0], keys(ADMINS[0])[0].callback_data)); // later taps keep the ID
  expect(edits(before).at(-1).text).toContain('FormSG Response ID: 6AD8500B1D0AE72F026CFA75');
});

test('a bad Response ID after submit is asked again; nothing is skipped', async () => {
  await sendAll([...FRESH_MC, photo(), SUBMIT, text('nope'), text('still nope')]);
  expect(b.toUser().at(-1)).toBe(`Invalid Response ID, e.g. ${EG}\n\n${FORM_Q}`);
  expect(JSON.parse(b.store.get('form:111')).step).toBe('formsg');
});

test('the ID keeps an earlier acknowledgement and the BatSys button', async () => {
  await sendAll([...FRESH_MC, photo(), SUBMIT]);
  await send(adminTap(ADMINS[1], keys(ADMINS[1])[0].callback_data));
  const before = b.calls.length;
  await send(text(EG));
  expect(edits(before)).toHaveLength(2);
  for (const e of edits(before)) {
    expect(e.text).toContain(`FormSG Response ID: ${EG}`);
    expect(e.text).toEndWith('\n\n👍 Acknowledged by Admin B');
    expect(e.reply_markup.inline_keyboard[0].map((k) => k.text)).toEqual(['Added to BatSys?']);
  }
  expect(b.userEdit()).toEndWith('\n\n👍 Acknowledged by Admin B');
});

test('/start while the ID is pending drops the prompt; the copies stay Pending', async () => {
  await sendAll([...FRESH_MC, photo(), SUBMIT]);
  const before = b.calls.length;
  await send(text('/start'));
  expect(lastToUser().text).toBe('Continue as PTE Tan Ah Kow?');
  expect(edits(before)).toHaveLength(0);
});

test('an ID sent after the MC has expired is not lost silently', async () => {
  await sendAll([...FRESH_MC, photo(), SUBMIT]);
  b.store.delete(`sub:${keys(ADMINS[0])[0].callback_data.split(':')[1]}`);
  await send(text(EG));
  expect(lastToUser().text).toBe(`Your MC / Status has expired, so the ID was not added. Please send it to your commander: ${EG}`);
  expect(b.store.has('form:111')).toBe(false);
});

test('approving a sick request reminds about the 40 SAR form; an appointment does not', async () => {
  await approveSick();
  const reminder = `Reminder: After visiting the doctor, complete the (<a href="https://go.gov.sg/medicalforms-40sar">40 SAR Report Sick Form</a>), and keep the FormSG's Response ID e.g. 6ad8500b1d0ae72f026cfa75`;
  expect(b.calls.some((c) => c.chat_id === USER.id && c.text === reminder && c.parse_mode === 'HTML')).toBe(true);
  const count = () => b.calls.filter((c) => c.text?.startsWith('Reminder:')).length;
  await sendAll([text('/start'), tap('profile:yes'), ...APPT_FLOW.slice(3)]);
  await send(adminTap(ADMINS[0], keys(ADMINS[0])[0].callback_data));
  expect(count()).toBe(1);
});

test('an open request can be skipped: "Not for any request above" sends an unlinked MC', async () => {
  await approveSick();
  await sendAll(MC_FLOW.slice(0, 3));
  const opts = lastToUser().reply_markup.inline_keyboard.map(([k]) => k);
  expect(opts.map((k) => k.text)).toEqual([expect.stringMatching(/^🤒 .* sick request$/), '📄 Not for any request above']);
  await sendAll([tap('link:none'), ...MC_FLOW.slice(3), photo(), SUBMIT]);
  const mc = posts(ADMINS[0]).at(-1);
  expect(mc.text).toContain('📄 MC / STATUS\nPTE Tan Ah Kow\nFormSG Response ID: ⏳ Pending\nReason / Status:');
  expect(mc.reply_parameters).toBeUndefined();
  expect(b.store.get('grant:111').size).toBe(1); // still open
});

test('two open requests: soldier picks which one the MC is for', async () => {
  await approveSick();
  await sendAll([text('/start'), tap('profile:yes'), ...APPT_FLOW.slice(3)]);
  await send(adminTap(ADMINS[1], keys(ADMINS[1])[0].callback_data));
  await sendAll(MC_FLOW.slice(0, 3));
  const q = lastToUser();
  expect(q.text).toBe('Which request is this MC / Status for?');
  const opts = q.reply_markup.inline_keyboard.map(([k]) => k);
  expect(opts.map((k) => k.text)).toEqual([expect.stringMatching(/^🤒 .* sick request$/), expect.stringContaining(`medical appointment ${APPT_DAY} 1400`), '📄 Not for any request above']);
  await sendAll([tap(opts[1].callback_data), ...MC_FLOW.slice(3), photo(), SUBMIT]);
  const [, appt, mc] = posts(ADMINS[1]);
  expect(mc.text).toContain(`For: ${opts[1].text}`);
  expect(mc.reply_parameters.message_id).toBe(appt.result.message_id);
  expect([...b.store.get('grant:111').keys()]).toEqual([opts[0].callback_data.slice(5)]);
});

test('"Send MC / Status" under the approval starts a linked MC with only 4 questions', async () => {
  await approveSick();
  const mcfor = lastToUser().reply_markup.inline_keyboard[0][0].callback_data;
  await send(tap(mcfor));
  expect(b.toUser().at(-1)).toMatch(/^For: 🤒 .* sick request\n\nWhat new status are you given \/ What is your reason for MC\?$/);
  await sendAll([text('Light duty'), tap('today')]);
  expect(JSON.parse(b.store.get('form:111')).start).toBe(day());
  await sendAll([text(TOMORROW), photo(), SUBMIT]);
  expect(posts(ADMINS[0]).at(-1).text).toContain(`PTE Tan Ah Kow\nFor: 🤒`);
  expect(posts(ADMINS[0]).at(-1).text).toContain(`From ${day()} to ${APPT_DAY}`);
  await send(tap(mcfor)); // already used
  expect(b.toUser().at(-1)).toBe('This request already has an MC / Status, or it has expired.');
});

test('appointment grant stays open until a week after the appointment', async () => {
  const [d, m, y] = dayIn(100).split('/').map(Number);
  await sendAll([...APPT_FLOW.slice(0, 5), text(`${d}/${m}/${y} 1400`), ...APPT_FLOW.slice(6)]);
  await send(adminTap(ADMINS[0], keys(ADMINS[0])[0].callback_data));
  const [g] = b.store.get('grant:111').values();
  expect(JSON.parse(g).until).toBe(Date.UTC(y, m - 1, d + 7, 14, 0) - 8 * 3600e3); // SGT wall clock to epoch
});

test('second request offers the saved profile; Change re-asks rank and name', async () => {
  await sendAll(SICK_FLOW);
  await send(text('/start'));
  expect(b.toUser().at(-1)).toBe('Continue as PTE Tan Ah Kow?');
  await send(tap('profile:yes'));
  expect(b.toUser().at(-1)).toBe('How may I help you?');
  await sendAll([text('/start'), tap('profile:no')]);
  expect(b.toUser().at(-1)).toBe('What is your Rank?');
  await sendAll([tap('rank:CPL'), text('Lim Bee Hoon')]);
  expect(JSON.parse(b.store.get('form:111'))).toMatchObject({ rank: 'CPL', name: 'Lim Bee Hoon', step: 'type' });
});

test('appointment flow sends summary + screenshot; only an image is accepted', async () => {
  await sendAll(APPT_FLOW.slice(0, -3));
  for (const wrong of [text('attached'), doc('application/pdf')]) {
    await send(wrong);
    expect(b.toUser().at(-1)).toStartWith('Please send an image.\n\n');
  }
  await sendAll([photo(), tap('pledge:yes'), SUBMIT]);
  for (const admin of ADMINS) {
    const [post, copy] = b.toAdmin(admin);
    expect(post.text).toContain('REQUEST TO ATTEND MEDICAL APPOINTMENT');
    expect(post.text).toContain('Reason: Eczema');
    expect(post.text).toContain(`Time: ${APPT_DAY} 1400`);
    expect(post.text).toContain('Clinic: SGH Dermatology');
    expect(post.text).toContain("I will seek my commander's approval");
    expect(copy.method).toBe('copyMessage');
  }
});

test('/overview shows counts, who is waiting, and each status, for admins only', async () => {
  await approveSick(ADMINS[1]); // approved, then MC sent
  await linkedMc();
  await sendAll([photo(), SUBMIT]);
  await sendAll([text('/start'), tap('profile:yes'), ...SICK_FLOW.slice(3)]); // rejected
  await send(adminTap(ADMINS[0], keys(ADMINS[0])[1].callback_data));
  await send(adminText(ADMINS[0], 'secret medical reason'));
  await sendAll([text('/start'), tap('profile:yes'), ...SICK_FLOW.slice(3)]); // approved, no MC yet
  await send(adminTap(ADMINS[0], keys(ADMINS[0])[0].callback_data));
  await sendAll([text('/start'), tap('profile:yes'), ...APPT_FLOW.slice(3)]); // waiting
  await send(adminText(ADMINS[0], '/overview'));
  const out = b.toAdmin(ADMINS[0]).at(-1).text.replace(/\d\d:\d\d /g, '');
  expect(out).toBe([
    `[For Admin] Overview for ${day()}`,
    '',
    '🤒 Report sick: 3 (2 ✅, 1 ❌)',
    '🏥 Medical appointment: 1 (1 ⏳)',
    '📄 MC / Status: 1 (1 ⏳)',
    '',
    '⏳ Waiting',
    `PTE Tan Ah Kow, MC ${MC_FROM} to ${MC_TO}`,
    `PTE Tan Ah Kow, medical appointment ${APPT_DAY} 1400`,
    '',
    '📄 Awaiting MC',
    'PTE Tan Ah Kow, sick request',
    '',
    '🤒 Report sick',
    'PTE Tan Ah Kow, sick request – ✅ Approved by Admin B',
    'PTE Tan Ah Kow, sick request – ❌ Rejected by Admin A',
    'PTE Tan Ah Kow, sick request – ✅ Approved by Admin A',
    '',
    '🏥 Medical appointment',
    `PTE Tan Ah Kow, medical appointment ${APPT_DAY} 1400 – ⏳ waiting`,
    '',
    '📄 MC / Status',
    `PTE Tan Ah Kow, MC ${MC_FROM} to ${MC_TO} – ⏳ not yet acknowledged`,
  ].join('\n'));
  expect(out).not.toContain('Fever'); // no medical details
  expect(out).not.toContain('secret');
  await send(text('/overview')); // non-admin: told it is admin-only, no form started
  expect(b.toUser().at(-1)).toBe('Only admins can use /overview. Send /start to make a request.');
  expect(b.store.has('form:111')).toBe(false);
});

test('rank question offers all ranks with the new wording', async () => {
  await send(text('/start'));
  const q = b.calls.find((c) => c.method === 'sendMessage');
  expect(q.text).toBe('What is your Rank?');
  expect(q.reply_markup.inline_keyboard.flat().map((k) => k.text))
    .toEqual(['REC', 'PTE', 'LCP', 'CPL', 'CFC', '3SG', '2SG', '2LT', 'LTA']);
});

const captioned = () => { const f = doc('image/jpeg'); f.message.caption = 'Page 1 of 1'; return f; };
test.each([['PDF', () => doc('application/pdf'), '[For Admin]'], ['captioned image document', captioned, '[For Admin] Page 1 of 1']])(
  'mc flow forwards a %s to every admin',
  async (_, file, caption) => {
    await approveSick();
    const f = file();
    await linkedMc();
    await sendAll([f, SUBMIT]);
    for (const admin of ADMINS) {
      const [post, copy] = b.toAdmin(admin).slice(-2);
      expect(post.text).toContain('MC / STATUS');
      expect(post.text).toContain('Reason / Status: Sprained ankle, light duty');
      expect(post.text).toContain(`From ${MC_FROM} to ${MC_TO}`);
      expect(copy).toMatchObject({ method: 'copyMessage', from_chat_id: 111, message_id: f.message.message_id, caption });
      expect(copy.reply_parameters.message_id).toBe(post.result.message_id);
    }
  },
);

test('rejects a wrong or missing secret, and everything when WEBHOOK_SECRET is unset', async () => {
  expect(await send(text('/start'), 'wrong')).toBe(401);
  expect(await send(text('/start'), '')).toBe(401);
  expect(await send(text('/start'), ENV.WEBHOOK_SECRET + 'x')).toBe(401); // right prefix, different length
  expect(b.calls).toHaveLength(0);
  delete process.env.WEBHOOK_SECRET;
  expect(await send(text('/start'), '')).toBe(401);
});

test('ignores group chats', async () => {
  expect(await send(groupText('/start'))).toBe(200);
  expect(b.calls).toHaveLength(0);
});

test('text at a button step re-asks; stale taps are ignored', async () => {
  await send(text('/start'));
  await send(text('PTE'));
  expect(b.toUser().at(-1)).toContain('tap one of the buttons');
  const before = b.calls.length;
  await send(tap('type:sick')); // wrong step
  await send(tap('today')); // not the start-date step
  expect(b.calls.slice(before).map((c) => c.method)).toEqual(['answerCallbackQuery', 'answerCallbackQuery']);
  await send(tap('rank:PTE'));
  await send(tap('rank:PTE')); // double tap on an old keyboard
  expect(JSON.parse(b.store.get('form:111'))).toMatchObject({ step: 'name', rank: 'PTE' });
});

test('a bad answer is re-asked with the same question, without advancing', async () => {
  await sendAll(SICK_FLOW.slice(0, 8)); // at the time step
  await send(text('2500'));
  expect(b.toUser().at(-1)).toBe('Invalid time. Use 24h, e.g. 0830.\n\nWhat time will you visit the doctor? (24h format, e.g. 0830)');
  expect(JSON.parse(b.store.get('form:111'))).toMatchObject({ step: 'time' });
  expect(JSON.parse(b.store.get('form:111')).time).toBeUndefined();
});

test.each([['rank', SICK_FLOW.slice(0, 8)], ['profile', [...SICK_FLOW, text('/start'), tap('profile:yes'), tap('type:mc')]]])(
  '/start mid-form restarts at the %s step',
  async (first, setup) => {
    await sendAll(setup);
    await send(text('/start'));
    const fresh = JSON.parse(b.store.get('form:111'));
    expect(fresh.step).toBe(first);
    expect(fresh.type).toBeUndefined();
  },
);

test('file step rejects non-PDF documents and text', async () => {
  await approveSick();
  await linkedMc();
  await send(doc('application/zip'));
  await send(text('here'));
  expect(b.toUser().slice(-2).every((t) => t.includes('photo or a PDF'))).toBe(true);
  expect(posts(ADMINS[0])).toHaveLength(1); // only the sick request
});

test('one unreachable admin does not block the others', async () => {
  b.failFor.add(ADMINS[0]);
  await sendAll(SICK_FLOW);
  expect(b.toAdmin(ADMINS[1])[0].text).toContain('REQUEST TO REPORT SICK');
  expect(b.toUser().at(-1)).toContain('Submitted');
});

test('all admins unreachable tells the user and allows retry', async () => {
  ADMINS.forEach((a) => b.failFor.add(a));
  await sendAll(SICK_FLOW);
  expect(b.toUser().at(-1)).toContain('Failed to send');
  expect(JSON.parse(b.store.get('form:111')).step).toBe('review');
  b.failFor.clear();
  await send(SUBMIT);
  expect(b.toUser().at(-1)).toContain('Submitted');
});

test('/cancel clears the form; next message restarts', async () => {
  await sendAll([text('/start'), tap('rank:PTE')]);
  await send(text('/cancel'));
  expect(b.store.size).toBe(0);
  expect(b.toUser().at(-1)).toContain('Cancelled');
  await send(text('hello'));
  expect(b.toUser().at(-1)).toContain('What is your Rank?');
});

test.each([['sick', SICK_FLOW, `Symptoms since: ${expand(YESTERDAY)}\nLaterality: Left`], ['appt', APPT_FLOW, 'Clinic: SGH Dermatology']])(
  '%s flow: review shows the answers before anything reaches admins',
  async (_, flow, line) => {
    await sendAll(flow.slice(0, -1));
    const q = lastToUser();
    expect(q.text).toStartWith('Please check your details:\n\n');
    expect(q.text).toContain('PTE Tan Ah Kow');
    expect(q.text).toContain(line);
    expect(q.reply_markup.inline_keyboard[0].map((k) => k.text)).toEqual(['✅ Submit', '🔄 Start over']);
    expect(posts(ADMINS[0])).toHaveLength(0);
  },
);

test('review Start over discards the answers; a stale Submit tap is ignored', async () => {
  await sendAll(SICK_FLOW.slice(0, -1));
  await send(tap('review:no'));
  expect(b.toUser().at(-1)).toBe('What is your Rank?');
  expect(JSON.parse(b.store.get('form:111'))).toEqual({ step: 'rank', ids: expect.any(Array) });
  await send(SUBMIT); // old review keyboard
  expect(posts(ADMINS[0])).toHaveLength(0);
  await sendAll(SICK_FLOW.slice(1));
  expect(posts(ADMINS[0])).toHaveLength(1);
  // the first attempt's messages are cleaned up too
  expect(b.calls.find((c) => c.method === 'deleteMessages').message_ids).toContain(SICK_FLOW[0].message.message_id);
});

test('double tap on Submit sends once and starts nothing', async () => {
  await sendAll([...SICK_FLOW, SUBMIT]);
  expect(posts(ADMINS[0])).toHaveLength(1);
  expect(b.toUser().at(-1)).toEndWith('Submitted ✅');
  expect(b.store.has('form:111')).toBe(false);
});

test('edited messages are ignored', async () => {
  await sendAll(SICK_FLOW.slice(0, 3));
  const before = b.calls.length;
  await send({ update_id: 0, edited_message: { ...SICK_FLOW[2].message, text: 'Tan Ah Beng' } });
  expect(b.calls.length).toBe(before);
  expect(JSON.parse(b.store.get('form:111')).name).toBe('Tan Ah Kow');
});

test('answers are trimmed; blank answers are re-asked', async () => {
  await sendAll([text('/start'), tap('rank:PTE'), text('   ')]);
  expect(b.toUser().at(-1)).toBe('Please type your answer.\n\nWhat is your Name?');
  await send(text('  Tan Ah Kow  '));
  expect(JSON.parse(b.store.get('form:111'))).toMatchObject({ step: 'type', name: 'Tan Ah Kow' });
});

test('soldier without a username is identified by user id', async () => {
  const cq = SUBMIT.callback_query;
  await sendAll([...SICK_FLOW.slice(0, -1), { update_id: 0, callback_query: { ...cq, from: { id: USER.id } } }]);
  expect(posts(ADMINS[0])[0].text).toEndWith('Sent by: user id 111');
});

test('"Send MC / Status" mid-form replaces that form; an unknown id is refused', async () => {
  await approveSick();
  const mcfor = lastToUser().reply_markup.inline_keyboard[0][0].callback_data;
  await sendAll([text('/start'), tap('profile:yes'), tap('type:sick')]);
  await send(tap(mcfor));
  expect(JSON.parse(b.store.get('form:111'))).toMatchObject({ step: 'reason', type: 'mc' });
  await send(tap('mcfor:bogus'));
  expect(b.toUser().at(-1)).toBe('This request already has an MC / Status, or it has expired.');
});

test.each([['Approve', 0], ['Reject', 1]])('%s on an expired request does nothing', async (_, i) => {
  await sendAll(SICK_FLOW);
  const data = keys(ADMINS[0])[i].callback_data;
  b.store.delete(`sub:${data.split(':')[1]}`);
  const before = b.calls.length;
  await send(adminTap(ADMINS[0], data));
  expect(b.calls.slice(before).map((c) => c.method)).toEqual(['answerCallbackQuery']);
});

test('reject reason typed after the request expired', async () => {
  await sendAll(SICK_FLOW);
  const reject = keys(ADMINS[0])[1].callback_data;
  await send(adminTap(ADMINS[0], reject));
  b.store.delete(`sub:${reject.slice(7)}`);
  await send(adminText(ADMINS[0], 'See MO'));
  expect(edits().at(-1).text).toBe('[For Admin] This request has expired.');
  expect(b.store.has(`rej:${ADMINS[0]}`)).toBe(false);
});

test('overlong reject reason is refused and the reject stays pending', async () => {
  await sendAll(SICK_FLOW);
  await send(adminTap(ADMINS[0], keys(ADMINS[0])[1].callback_data));
  await send(adminText(ADMINS[0], 'x'.repeat(501)));
  expect(b.toAdmin(ADMINS[0]).at(-1).text).toBe('[For Admin] Too long, please keep it under 500 characters.');
  expect(b.store.has(`rej:${ADMINS[0]}`)).toBe(true);
  await send(adminText(ADMINS[0], 'See MO'));
  expect(lastToUser().text).toContain('Reason: See MO');
});

test('admin sending /start drops their pending reject', async () => {
  await sendAll(SICK_FLOW);
  await send(adminTap(ADMINS[0], keys(ADMINS[0])[1].callback_data));
  await send(adminText(ADMINS[0], '/start'));
  expect(b.store.has(`rej:${ADMINS[0]}`)).toBe(false);
  expect(b.toAdmin(ADMINS[0]).at(-1).text).toBe('What is your Rank?');
  expect(b.userEdit()).toBeUndefined(); // request still undecided
});

test('/overview on a day with no submissions', async () => {
  await send(adminText(ADMINS[0], '/overview'));
  expect(b.toAdmin(ADMINS[0]).at(-1).text).toBe([
    `[For Admin] Overview for ${day()}`, '',
    '🤒 Report sick: 0', '🏥 Medical appointment: 0', '📄 MC / Status: 0', '',
    '⏳ Waiting\nNone', '', '📄 Awaiting MC\nNone', '',
    '🤒 Report sick\nNone', '', '🏥 Medical appointment\nNone', '', '📄 MC / Status\nNone',
  ].join('\n'));
});

test('backend errors still return 200', async () => {
  globalThis.fetch = async () => Response.json({ error: 'redis down' });
  expect(await send(text('/start'))).toBe(200);
});

test('a second Submit while the first is in flight sends nothing', async () => {
  await sendAll(SICK_FLOW.slice(0, -1));
  b.store.set('submit:111', '1');
  await send(SUBMIT);
  expect(posts(ADMINS[0])).toHaveLength(0);
});

test('a button the request no longer offers is ignored', async () => {
  await sendAll(SICK_FLOW);
  const id = keys(ADMINS[0], 0)[0].callback_data.split(':')[1];
  for (const action of ['seen', 'batsys']) await send(adminTap(ADMINS[0], `${action}:${id}`));
  expect(edits()).toHaveLength(0);
});

test('an admin tapping a button on their own request is told why', async () => {
  b.store.set('sub:own', new Map([['data', JSON.stringify({ id: 'own', user: ADMINS[0], type: 'sick', msgs: [] })]]));
  await send(adminTap(ADMINS[0], 'approve:own'));
  expect(b.calls.findLast((c) => c.method === 'answerCallbackQuery').text).toContain('cannot act on your own request');
  expect(b.store.get('sub:own').has('decided')).toBe(false);
});

// --- admin tap: answered only once the claim is stored, in few round trips ---
const answers = () => b.calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.text);

test.each([
  ['approve', 0, 'decided', '✅ Approved'],
  ['seen', 1, 'seen', '👍 Acknowledged'],
])('%s: the tap is answered only after Redis has the claim, and says so', async (_, nthPost, field, toast) => {
  if (nthPost) { await approveSick(); await linkedMc(); await sendAll([photo(), SUBMIT]); } else await sendAll(SICK_FLOW);
  const data = keys(ADMINS[1])[0].callback_data;
  const subKey = `sub:${data.split(':')[1]}`;
  let storedWhenAnswered;
  const respond = b.respond;
  b.respond = (url, body) => {
    if (url.endsWith('/answerCallbackQuery')) storedWhenAnswered = b.store.get(subKey).get(field);
    return respond(url, body);
  };
  await send(adminTap(ADMINS[1], data));
  expect(storedWhenAnswered).toContain('Admin B');
  expect(answers().at(-1)).toBe(toast);
});

test('an approval takes 4 sequential round trips (was 10)', async () => {
  await sendAll(SICK_FLOW);
  const approve = keys(ADMINS[1])[0].callback_data;
  // Hold every call; release whatever is waiting together, as one wave. Calls made in parallel share a wave,
  // so the wave count is the sequential round-trip count, independent of machine speed.
  const fast = globalThis.fetch;
  let held = [], waves = 0;
  globalThis.fetch = (url, init) => new Promise((resolve) => {
    if (!held.length) setImmediate(() => { const now = held; held = []; waves++; now.forEach((go) => go()); });
    held.push(() => resolve(fast(url, init)));
  });
  await send(adminTap(ADMINS[1], approve));
  expect(waves).toBe(4); // lookup, claim, one parallel batch, then the reminder kept below the approval
  expect(lastToUser().text).toStartWith('✅ Approved by Admin B');
});

async function checkHealth({ fresh = true } = {}) {
  if (fresh) resetHealthCache();
  let status, body;
  await health({}, { status(c) { status = c; return this; }, json(j) { body = j; } });
  return { status, body };
}

test('health: 200 when Redis, webhook and admins are fine', async () => {
  expect(await checkHealth()).toEqual({ status: 200, body: { ok: true, redis: true, webhook: true, admins: true } });
});

test.each([
  ['redis', () => { globalThis.fetch = async (url, init) => Response.json(String(url).includes('/bot') ? b.respond(String(url), {}) : { error: 'down' }); }],
  ['webhook', () => { b.webhookInfo = { last_error_date: Math.floor(Date.now() / 1000) - 60, last_error_message: 'Wrong response' }; }],
  ['webhook', () => { b.webhookInfo = { url: '' }; }],
  ['admins', () => { delete process.env.ADMINS; }],
])('health: 503 when %s is down', async (part, breakIt) => {
  breakIt();
  const { status, body } = await checkHealth();
  expect(status).toBe(503);
  expect(body).toMatchObject({ ok: false, [part]: false });
});

test('health: repeat and concurrent hits within 30s reuse one check', async () => {
  await checkHealth();
  await Promise.all([checkHealth({ fresh: false }), checkHealth({ fresh: false })]);
  expect(b.calls.filter((c) => c.method === 'getWebhookInfo')).toHaveLength(1);
});

// --- concurrency ---
test('two admins approving at once: exactly one wins', async () => {
  await sendAll(SICK_FLOW);
  const approve = keys(ADMINS[0])[0].callback_data;
  await Promise.all(ADMINS.map((a) => send(adminTap(a, approve))));
  expect(b.toUser().filter((t) => t.startsWith('✅ Approved by'))).toHaveLength(1);
  expect(b.store.get('grant:111').size).toBe(1);
  expect(answers().filter((t) => t === '✅ Approved')).toHaveLength(1); // the loser is not told it won
});

test('two Submit taps at once send one request', async () => {
  await sendAll(SICK_FLOW.slice(0, -1));
  await Promise.all([send(SUBMIT), send(SUBMIT)]);
  expect(posts(ADMINS[0])).toHaveLength(1);
});

// --- stress ---
test("max-length answers and reason keep every message under Telegram's 4096 limit", async () => {
  const long = 'a'.repeat(500);
  await sendAll([text('/start'), tap('rank:PTE'), text('x'.repeat(60)), tap('type:sick'), text(long), text(YESTERDAY),
    tap('body:Left'), text(long), text('0830'), tap('ack:yes'), SUBMIT]);
  await send(adminTap(ADMINS[0], keys(ADMINS[0])[1].callback_data));
  await send(adminText(ADMINS[0], long));
  expect(lastToUser().text).toContain(`Reason: ${long}`);
  expect(Math.max(...b.calls.filter((c) => c.text).map((c) => c.text.length))).toBeLessThan(4096);
});

test('a long form thread is deleted in batches of 100', async () => {
  await sendAll([text('/start'), tap('rank:PTE'), ...Array.from({ length: 60 }, () => text('123')), ...SICK_FLOW.slice(2)]);
  const dels = b.calls.filter((c) => c.method === 'deleteMessages').map((c) => c.message_ids.length);
  expect(dels).toHaveLength(2);
  expect(dels[0]).toBe(100);
});

// --- partial failures ---
test('a failed message cleanup still completes the submit', async () => {
  const respond = b.respond;
  b.respond = (url, body) => (url.endsWith('/deleteMessages') ? { ok: false, description: 'too old' } : respond(url, body));
  await sendAll(SICK_FLOW);
  expect(b.toUser().at(-1)).toEndWith('Submitted ✅');
  expect(b.store.has('form:111')).toBe(false);
});

test('an admin copy that fails to update does not block the decision', async () => {
  await sendAll(SICK_FLOW);
  b.failFor.add(ADMINS[0]);
  await send(adminTap(ADMINS[1], keys(ADMINS[1])[0].callback_data));
  expect(edits().find((e) => e.chat_id === ADMINS[1]).text).toEndWith('✅ Approved by Admin B');
  expect(lastToUser().text).toStartWith('✅ Approved by Admin B');
  expect(b.store.get('grant:111').size).toBe(1);
});

// --- time ---
test('an approved request is no longer offered for an MC after its week', async () => {
  await approveSick();
  setSystemTime(new Date(Date.now() + 8 * 864e5));
  try {
    await sendAll(MC_FLOW.slice(0, 3));
    expect(b.toUser().at(-1)).toBe('What new status are you given / What is your reason for MC?');
  } finally {
    setSystemTime();
  }
});

// --- authorization / forged input ---
test("a soldier cannot use another soldier's Send MC button", async () => {
  await approveSick();
  const mcfor = lastToUser().reply_markup.inline_keyboard[0][0].callback_data;
  await send(adminTap(222, mcfor)); // non-admin 222 in their own chat
  expect(b.calls.findLast((c) => c.chat_id === 222).text).toBe('This request already has an MC / Status, or it has expired.');
  expect(b.store.has('form:222')).toBe(false);
});

test.each([['rank', [text('/start')], 'rank:GEN'], ['type', SICK_FLOW.slice(0, 3), 'type:hack']])(
  'a forged %s button is ignored',
  async (step, setup, data) => {
    await sendAll(setup);
    const before = b.calls.length;
    await send(tap(data));
    expect(b.calls.slice(before).map((c) => c.method)).toEqual(['answerCallbackQuery']);
    expect(JSON.parse(b.store.get('form:111')).step).toBe(step);
  },
);

// --- at-least-once submit: the form is deleted last, so any earlier Redis failure is retried ---
test.each([
  ['before any admin is messaged', ['HSET', 1], 1],
  ['after the admins were messaged', ['HSET', 2], 2],
  ['at the final form delete', ['DEL', 1], 2],
])('Redis failing %s: the soldier retries, admins get it at least once, buttons work', async (_, failOn, copies) => {
  await sendAll(SICK_FLOW.slice(0, -1));
  b.failOn = failOn;
  await send(SUBMIT);
  expect(b.toUser().at(-1)).toContain('Failed to send');
  await send(SUBMIT);
  expect(b.toUser().at(-1)).toEndWith('Submitted ✅');
  expect(posts(ADMINS[0])).toHaveLength(copies);
  await send(adminTap(ADMINS[1], keys(ADMINS[1], 0)[0].callback_data)); // the first copy's Approve
  expect(lastToUser().text).toStartWith('✅ Approved by Admin B');
});
