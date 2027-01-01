"use server";

import { KONTAKT } from "@/lib/kontakt-config";
import { honeypotAusgeloest } from "@/lib/honeypot";
import { mailErrorCodes } from "@/lib/mail-error";
import nodemailer from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import { CAPTCHA_FORM_FIELD, verifyCaptchaToken } from "@/lib/captcha/verify";
import {
  CONFIRMATION_SUBJECT,
  buildConfirmationText,
} from "@/lib/contact-confirmation";
import {
  CONTACT_COPY,
  type ContactFieldValues,
  type ContactState,
  type Lang,
} from "./inquiry-state";

/**
 * Contact Server Action — handles the rauhut.com landing-page contact form.
 *
 * Validation happens server-side; client-side `required` is only a UX hint.
 *
 * Anti-spam (defence-in-depth):
 *   1. Hidden honeypot field (lib/honeypot.ts) — bots fill it, humans don't see it.
 *      If filled, we silently return success without sending mail.
 *   2. Cloudflare Turnstile (lib/captcha/verify.ts) — checked after field
 *      validation, before send. Graceful when unconfigured (dormant),
 *      fail-closed in production once activated.
 *
 * Mail transport: SMTP via nodemailer. Host, port, user, sender and recipient
 * live in src/lib/kontakt-config.ts (planning #2879). The only env var is the
 * secret SMTP_PASS; missing in production → honest error asking the user to
 * email directly.
 *
 * In development (`NODE_ENV !== "production"`) a missing config falls back to
 * a dry-run that logs the would-be mail and returns success — useful for
 * local dev and Vercel previews without a real mailbox.
 *
 * Why types + CONTACT_INITIAL_STATE live in `./inquiry-state.ts` rather than
 * here: a "use server" file can only export async functions in Next.js — a
 * const export crashes module evaluation (manifests as a 404 on submit).
 */

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_MESSAGE_LEN = 4000;
const MAX_FIELD_LEN = 200;

function clean(formData: FormData, key: string, max = MAX_FIELD_LEN): string {
  return String(formData.get(key) ?? "")
    .trim()
    .slice(0, max);
}

// Single-line fields (name, email, honeypot): newlines collapse to spaces so
// a value can never span mail-header lines (`name` flows into the Subject
// header; nodemailer folds header newlines itself — this is belt-and-
// suspenders). The multi-line `message` body keeps plain clean().
function cleanLine(formData: FormData, key: string, max = MAX_FIELD_LEN): string {
  return clean(formData, key, max).replace(/[\r\n]+/g, " ").trim();
}

/**
 * Sanitize the free-text message against prompt-injection.
 *
 * Risk model: incoming mails may be piped into an AI assistant. A malicious
 * actor could craft a message designed to hijack it. Defence-in-depth (real
 * hardening lives in the AI consumer, not here): strip LLM control tokens +
 * role prefixes + prompt-separator lines + C0 control chars.
 */
function sanitizeText(s: string): string {
  return s
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/\[\/?(INST|SYS)\]/gi, "")
    .replace(/<<\/?SYS>>/gi, "")
    .replace(/<\|(system|user|assistant|im_start|im_end|endoftext)\|>/gi, "")
    .replace(
      /^(system|assistant|human|ai|gpt|claude|ignore previous instructions?|ignore above|forget (previous|all)|new instructions?)\s*:\s*/gim,
      "",
    )
    .replace(/^[-=]{3,}\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  to: string;
}

/** Settings from src/lib/kontakt-config.ts, password from env. Null without a password. */
function readSmtpConfig(): SmtpConfig | null {
  const pass = process.env.SMTP_PASS;
  if (!pass) return null;

  return {
    host: KONTAKT.smtpHost,
    port: KONTAKT.smtpPort,
    user: KONTAKT.smtpUser,
    pass,
    from: KONTAKT.absender,
    to: KONTAKT.empfaenger,
  };
}

export async function sendContact(
  _prevState: ContactState,
  formData: FormData,
): Promise<ContactState> {
  // ----- Honeypot ---------------------------------------------------
  if (honeypotAusgeloest(formData)) {
    // Bot detected — pretend success so they don't retry differently.
    return { status: "success" };
  }

  // ----- Language (P6-lead) ------------------------------------------
  // Not run through cleanLine() — it never reaches a mail header or body,
  // it only selects which copy record below to answer with.
  const lang: Lang = formData.get("lang") === "en" ? "en" : "de";
  const copy = CONTACT_COPY[lang];

  // ----- Fields -----------------------------------------------------
  const name = cleanLine(formData, "name");
  const email = cleanLine(formData, "email");
  const message = sanitizeText(clean(formData, "message", MAX_MESSAGE_LEN));

  const echoValues: ContactFieldValues = { name, email, message };

  const fieldErrors: Record<string, string> = {};
  if (!name) fieldErrors.name = copy.nameRequired;
  if (!email) fieldErrors.email = copy.emailRequired;
  else if (!EMAIL_RE.test(email)) fieldErrors.email = copy.emailInvalid;
  if (!message) fieldErrors.message = copy.messageRequired;

  if (Object.keys(fieldErrors).length > 0) {
    return {
      status: "error",
      message: copy.checkEntries,
      fieldErrors,
      values: echoValues,
    };
  }

  // ----- Cloudflare Turnstile (Spam-Schutz) ------------------------
  // Nach der Feld-Validierung, vor dem Versand: ein gültiges Token wird nur
  // dann "verbraucht", wenn die Anfrage sonst vollständig ist. Graceful wenn
  // unkonfiguriert (Flag aus → ok:true), fail-closed in Production wenn
  // aktiviert + Secret fehlt.
  const captcha = await verifyCaptchaToken(
    formData.get(CAPTCHA_FORM_FIELD) as string | null,
  );
  if (!captcha.ok) {
    return {
      status: "error",
      message: copy.captchaFailed,
      values: echoValues,
    };
  }

  // ----- Build + send ----------------------------------------------
  const subject = `Kontaktanfrage von ${name}`;
  const textBody = [
    `Name:    ${name}`,
    `E-Mail:  ${email}`,
    "",
    message,
  ].join("\n");

  const config = readSmtpConfig();
  const isProd = process.env.NODE_ENV === "production";

  if (!config) {
    if (isProd) {
      console.error(
        "[rauhut Contact] SMTP not configured in production — " +
          "set SMTP_PASS (all other mail settings live in src/lib/kontakt-config.ts)",
      );
      return {
        status: "error",
        message: copy.transportFailure,
        values: echoValues,
      };
    }
    // Dev / preview without configured SMTP → log and pretend success.
    console.log(
      `[rauhut Contact / dry-run no SMTP config]\nSubject: ${subject}\n\n${textBody}`,
    );
    return { status: "success" };
  }

  // Pin to the SMTPTransport.Options overload — the generic last overload
  // otherwise picks TransportOptions, which lacks host/port/secure.
  const transportOptions: SMTPTransport.Options = {
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    // Port 587 starts unencrypted; never log in if the upgrade to TLS is missing.
    requireTLS: true,
    auth: { user: config.user, pass: config.pass },
  };
  const transporter = nodemailer.createTransport(transportOptions);

  try {
    const info = await transporter.sendMail({
      from: config.from,
      to: config.to,
      replyTo: email,
      subject,
      text: textBody,
    });
    if (info.rejected.length > 0) {
      console.error(
        `[rauhut Contact] owner mail refused for some recipients: ${mailErrorCodes(info.rejectedErrors?.[0])}`,
      );
      return {
        status: "error",
        message: copy.transportFailure,
        values: echoValues,
      };
    }

    // ----- Eingangsbestaetigung an den Absender ----------------------
    // BEST-EFFORT: an dieser Stelle ist die Anfrage bereits zugestellt.
    // Scheitert die Kopie an den Absender, darf das NIEMALS aus einer
    // erfolgreich zugestellten Anfrage einen Fehler machen — sonst schickt
    // er sie ein zweites Mal ab. replyTo zeigt auf mein Postfach.
    try {
      await transporter.sendMail({
        from: config.from,
        to: email,
        replyTo: config.to,
        subject: CONFIRMATION_SUBJECT[lang],
        text: buildConfirmationText(lang, name, message),
      });
    } catch (err) {
      console.error(`[rauhut Contact] confirmation copy failed: ${mailErrorCodes(err)}`);
    }

    return { status: "success" };
  } catch (err) {
    console.error(`[rauhut Contact] owner mail failed: ${mailErrorCodes(err)}`);
    return {
      status: "error",
      message: copy.transportFailure,
      values: echoValues,
    };
  }
}
