/**
 * A failed send may leave an error code in the server log, never the visitor
 * (planning #5012). The real form action sends through the real nodemailer to a mail
 * server of the test's own; what the action writes to the console is rendered the way
 * Node prints it, so an error object handed to console.error shows its fields here too.
 *
 * The fake server speaks no TLS, so the test drops `requireTLS` from the transport.
 * Everything else about the transport is the shipped one.
 *
 * Run: npm run test:unit. For the loader see inquiry.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { format } from "node:util";

import nodemailer from "nodemailer";

import { startFakeSmtp, type FakeSmtpOptions, type ReceivedMail } from "./test-support/fake-smtp.ts";
import type { ContactState, Lang } from "./inquiry-state.ts";

register("./test-support/ts-path-alias-loader.mjs", import.meta.url);

const { sendContact } = await import("./inquiry.ts");
const { CONTACT_COPY } = await import("./inquiry-state.ts");
const { KONTAKT } = await import("../../lib/kontakt-config.ts");
const { mailErrorCodes } = await import("../../lib/mail-error.ts");

const VISITOR = {
  name: "Erika Beispielfrau",
  email: "erika.beispielfrau@besucher.example",
  message: "Vertrauliche Anfrage zu einem Mandat in Esslingen.",
};
const OWNER = KONTAKT.empfaenger;
const LOG_METHODS = ["debug", "error", "info", "log", "warn"] as const;

process.env.SMTP_PASS = "only-for-the-fake-server";
delete process.env.TURNSTILE_SECRET_KEY;
const createTransport = nodemailer.createTransport as (options: object) => unknown;
Object.assign(nodemailer, {
  createTransport: (options: object) => createTransport({ ...options, requireTLS: false }),
});

interface Run {
  state: ContactState;
  log: string[];
  mails: ReceivedMail[];
}

async function submit(
  smtpOptions: FakeSmtpOptions,
  { recipient = OWNER, lang = "de" }: { recipient?: string; lang?: Lang } = {},
): Promise<Run> {
  const smtp = await startFakeSmtp(smtpOptions);
  const settings = { ...KONTAKT };
  const methods = LOG_METHODS.map((name) => [name, console[name]] as const);
  const log: string[] = [];

  Object.assign(KONTAKT, { smtpHost: "127.0.0.1", smtpPort: smtp.port, empfaenger: recipient });
  for (const name of LOG_METHODS) console[name] = (...args: unknown[]) => void log.push(format(...args));
  try {
    const form = new FormData();
    for (const [field, value] of Object.entries({ ...VISITOR, lang })) form.set(field, value);
    return { state: await sendContact({ status: "idle" }, form), log, mails: smtp.mails };
  } finally {
    for (const [name, method] of methods) console[name] = method;
    Object.assign(KONTAKT, settings);
    await smtp.close();
  }
}

/** The whole log is searched; the action's own lines are also compared word for word. */
function assertLog(log: string[], expected: string[]) {
  const all = log.join("\n");
  for (const [field, value] of Object.entries(VISITOR)) {
    assert.ok(!all.includes(value), `the visitor's ${field} is in the log:\n${all}`);
  }
  assert.ok(!all.includes("@"), `an address is in the log:\n${all}`);
  assert.deepEqual(
    log.filter((line) => line.startsWith("[rauhut Contact]")),
    expected,
  );
}

const errorState = (lang: Lang = "de"): ContactState => ({
  status: "error",
  message: CONTACT_COPY[lang].transportFailure,
  values: VISITOR,
});

test("both mails arrive: success, and nothing in the log", async () => {
  const { state, log, mails } = await submit({});
  assert.deepEqual(state, { status: "success" });
  assert.deepEqual(mails.map((mail) => mail.to), [[OWNER], [VISITOR.email]]);
  assertLog(log, []);
});

for (const lang of ["de", "en"] as const) {
  test(`the owner's mail, recipient refused (${lang}): the log names the codes only`, async () => {
    const { state, log, mails } = await submit(
      {
        refuseRecipient: (address) =>
          address === OWNER ? `550 5.7.1 <${address}> refuses mail for <${VISITOR.email}>` : undefined,
      },
      { lang },
    );
    assert.deepEqual(state, errorState(lang));
    assert.equal(mails.length, 0);
    assertLog(log, ["[rauhut Contact] owner mail failed: EENVELOPE/550"]);
  });
}

test("the owner's mail, message refused with a quote from it: the log names the codes only", async () => {
  const { state, log } = await submit({
    refuseMessage: () => `554 5.7.1 spam from ${VISITOR.email}: ${VISITOR.message}`,
  });
  assert.deepEqual(state, errorState());
  assertLog(log, ["[rauhut Contact] owner mail failed: EMESSAGE/554"]);
});

test("the owner's mail, one of two recipients refused: the log names the codes only", async () => {
  const second = "zweites-postfach@rauhut.example";
  const { state, log } = await submit(
    {
      refuseRecipient: (address) =>
        address === second ? `550 5.1.1 <${address}> unknown, sent for ${VISITOR.email}` : undefined,
    },
    { recipient: `${OWNER}, ${second}` },
  );
  assert.deepEqual(state, errorState());
  assertLog(log, ["[rauhut Contact] owner mail refused for some recipients: EENVELOPE/550"]);
});

test("the confirmation, visitor's address refused: still success, the log names the codes only", async () => {
  const { state, log, mails } = await submit({
    refuseRecipient: (address) =>
      address === VISITOR.email ? `550 5.1.1 <${address}>: user unknown` : undefined,
  });
  assert.deepEqual(state, { status: "success" });
  assert.deepEqual(mails.map((mail) => mail.to), [[OWNER]]);
  assertLog(log, ["[rauhut Contact] confirmation copy failed: EENVELOPE/550"]);
});

test("an error without usable codes is called unknown, not quoted", () => {
  assert.equal(mailErrorCodes(new Error(`no route for ${VISITOR.email}`)), "unknown");
  assert.equal(mailErrorCodes(VISITOR.email), "unknown");
  assert.equal(mailErrorCodes(null), "unknown");
  assert.equal(mailErrorCodes({ code: VISITOR.email, responseCode: VISITOR.email }), "unknown");
  assert.equal(mailErrorCodes({ code: "ECONNREFUSED" }), "ECONNREFUSED");
});
