import { schedule } from "node-cron";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const COLOMBO_OFFSET_MS = 330 * 60 * 1000;
const GRAPH_API_VERSION = "v21.0";

export function normalizeSriLankanWhatsAppPhone(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 10 && digits.startsWith("0")) digits = "94" + digits.slice(1);
  else if (digits.length === 9 && digits.startsWith("7")) digits = "94" + digits;
  if (!/^947\d{8}$/.test(digits)) {
    throw new Error("Customer phone number is not a valid Sri Lankan mobile number.");
  }
  return digits;
}

function serviceDateWindow(now, daysBefore) {
  const colomboNow = new Date(now + COLOMBO_OFFSET_MS);
  const start = Date.UTC(
    colomboNow.getUTCFullYear(),
    colomboNow.getUTCMonth(),
    colomboNow.getUTCDate() + daysBefore
  ) - COLOMBO_OFFSET_MS;
  return { start, end: start + 24 * 60 * 60 * 1000 };
}

function formattedServiceDate(timestamp, language) {
  const locale = language === "si" ? "si-LK" : "en-LK";
  return new Intl.DateTimeFormat(locale, {
    timeZone: "Asia/Colombo",
    day: "numeric",
    month: "long",
    year: "numeric"
  }).format(new Date(timestamp));
}

function readResponseBody(body) {
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return { message: body.slice(0, 1000) };
    }
  }
  return body && typeof body === "object" ? body : {};
}

export async function sendWhatsAppTemplateMessage(reminder, configuration, fetchImpl = fetch) {
  const recipient = normalizeSriLankanWhatsAppPhone(reminder.phone);
  const url = "https://graph.facebook.com/" + GRAPH_API_VERSION + "/" +
    encodeURIComponent(configuration.phoneNumberId) + "/messages";
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + configuration.accessToken,
      "Content-Type": "application/json"
    },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: recipient,
      type: "template",
      template: {
        name: configuration.templateName,
        language: { code: configuration.language },
        components: [{
          type: "body",
          parameters: [
            { type: "text", text: reminder.customer },
            { type: "text", text: reminder.registration + " / " + reminder.makeModel },
            { type: "text", text: formattedServiceDate(reminder.dueAt, configuration.language) }
          ]
        }]
      }
    })
  });
  const payload = readResponseBody(await response.text());
  if (response.status !== 200) {
    const providerError = payload.error;
    const details = providerError && typeof providerError === "object"
      ? [providerError.code, providerError.message].filter(Boolean).join(": ")
      : payload.message || "WhatsApp API returned HTTP " + response.status + ".";
    const error = new Error(String(details).slice(0, 1000));
    error.httpStatus = response.status;
    throw error;
  }
  return payload;
}

export async function sendDueWhatsAppServiceReminders(db, {
  env = process.env,
  now = Date.now(),
  fetchImpl = fetch,
  logger = console
} = {}) {
  const configuration = {
    accessToken: String(env.WHATSAPP_ACCESS_TOKEN || "").trim(),
    phoneNumberId: String(env.WHATSAPP_PHONE_NUMBER_ID || "").trim(),
    templateName: String(env.WHATSAPP_TEMPLATE_NAME || "service_reminder_template").trim(),
    language: String(env.WHATSAPP_TEMPLATE_LANGUAGE || "en").trim()
  };
  const daysBefore = Number(env.WHATSAPP_REMINDER_DAYS_BEFORE || 3);
  if (!configuration.accessToken || !configuration.phoneNumberId) {
    throw new Error("WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID must be configured.");
  }
  if (!configuration.templateName || !["en", "si"].includes(configuration.language) ||
      !Number.isInteger(daysBefore) || daysBefore < 1 || daysBefore > 90) {
    throw new Error("WhatsApp template name, language or reminder days configuration is invalid.");
  }

  const window = serviceDateWindow(now, daysBefore);
  const reminders = db.prepare(`
    SELECT r.id,r.registration,r.customer,r.phone,r.due_at AS dueAt,v.make_model AS makeModel
    FROM service_reminders r
    JOIN vehicles v ON v.registration=r.registration
    WHERE r.status='Pending' AND r.consent=1 AND r.reminder_sent=0
      AND (r.whatsapp_claim_until IS NULL OR r.whatsapp_claim_until<=?)
      AND r.due_at>=? AND r.due_at<?
    ORDER BY r.due_at,r.id
  `).all(now, window.start, window.end);
  const claimReminder = db.prepare(`
    UPDATE service_reminders
    SET whatsapp_claim_token=?,whatsapp_claim_until=?
    WHERE id=? AND status='Pending' AND consent=1 AND reminder_sent=0
      AND (whatsapp_claim_until IS NULL OR whatsapp_claim_until<=?)
  `);
  const updateSent = db.prepare(`
    UPDATE service_reminders
    SET reminder_sent=1,whatsapp_sent_at=?,whatsapp_message_id=?,whatsapp_last_error=NULL,
        whatsapp_claim_token=NULL,whatsapp_claim_until=NULL
    WHERE id=? AND status='Pending' AND consent=1 AND reminder_sent=0 AND whatsapp_claim_token=?
  `);
  const updateFailure = db.prepare(`
    UPDATE service_reminders
    SET whatsapp_last_error=?,whatsapp_claim_token=NULL,whatsapp_claim_until=NULL
    WHERE id=? AND status='Pending' AND consent=1 AND reminder_sent=0 AND whatsapp_claim_token=?
  `);
  const result = { matched: reminders.length, sent: 0, failed: 0 };

  for (const reminder of reminders) {
    const claimToken = randomUUID();
    const claim = claimReminder.run(claimToken, now + 5 * 60 * 1000, reminder.id, now);
    if (claim.changes !== 1) continue;
    try {
      const payload = await sendWhatsAppTemplateMessage(reminder, configuration, fetchImpl);
      const messageId = payload.messages?.[0]?.id || null;
      const updated = updateSent.run(now, messageId, reminder.id, claimToken);
      if (updated.changes === 1) {
        result.sent += 1;
        logger.info("WhatsApp service reminder sent.", {
          reminderId: reminder.id,
          httpStatus: 200,
          messageId
        });
      }
    } catch (error) {
      const message = (error.httpStatus ? "HTTP " + error.httpStatus + ": " : "") +
        String(error.message || error).slice(0, 1000);
      updateFailure.run(message, reminder.id, claimToken);
      result.failed += 1;
      logger.error("WhatsApp service reminder failed.", {
        reminderId: reminder.id,
        httpStatus: error.httpStatus || null,
        error: message
      });
    }
  }
  return result;
}

export function startWhatsAppReminderSchedule({
  dbPath,
  env = process.env,
  logger = console,
  run = sendDueWhatsAppServiceReminders
}) {
  if (!String(env.WHATSAPP_ACCESS_TOKEN || "").trim() ||
      !String(env.WHATSAPP_PHONE_NUMBER_ID || "").trim()) {
    logger.warn("WhatsApp service reminders are disabled: configure WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID.");
    return null;
  }

  let running = false;
  return schedule("0 9 * * *", async () => {
    if (running) return;
    running = true;
    let db;
    try {
      db = new DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout=15000;");
      const result = await run(db, { env, logger });
      logger.info("WhatsApp service reminder check finished.", result);
    } catch (error) {
      logger.error("WhatsApp service reminder check failed.", error);
    } finally {
      if (db) db.close();
      running = false;
    }
  }, { timezone: "Asia/Colombo", noOverlap: true });
}
