// Blog sign-up, confirmed by email: the form sends a link, and only an address whose owner
// confirms joins the Mandarin Hero blog's Resend segment for its language, which
// scripts/send_new_posts.py emails each new post to. Until then the address is nowhere in Resend's
// contacts, so it never gets a post.
// The link is signed (BLOG_CONFIRM_SECRET) and expires. It opens a page with a button rather than
// subscribing at once, as mail scanners open links by themselves.
// Fetch (Accept: application/json) gets JSON back; a plain form post is sent back to the page,
// at #subscribed or #subscribe-error.
import { createHmac, timingSafeEqual } from "node:crypto";

const SEGMENTS = {
  en: "10a16077-f4a4-4e44-98a4-ffef0adb4874", // Mandarin Hero blog (English)
  nl: "77fcc81a-e0df-4274-b309-b446be163a5d", // Mandarin Hero blog (Dutch)
};
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Links point here, never at the request's own host.
const SITE = "https://mandarinhero.app";
const SENDER = "Joe from Mandarin Hero <hello@mandarinhero.nuli.nl>";
const REPLY_TO = "hello@nuli.nl";
const VALID_FOR_MS = 2 * 24 * 60 * 60 * 1000;

// Each sign-up sends an email, from the same Resend plan as the app's account codes.
export const config = {
  path: "/api/blog-subscribe",
  rateLimit: { windowLimit: 5, windowSize: 60, aggregateBy: ["ip", "domain"] },
};

const TEXT = {
  en: {
    subject: "Confirm your sign-up",
    intro: "Tap the button and each new post on the Mandarin Hero blog comes to your inbox.",
    ignore: "Didn't sign up? Ignore this email and you won't hear from us.",
    confirm: "Confirm",
    ask: "One tap and each new post comes to {email}.",
    done: "You're subscribed. The next post will land in your inbox.",
    expired: "This link has expired. Sign up again on the blog.",
    failed: "That didn't work. Try the link again in a minute.",
    back: "Back to the blog",
  },
  nl: {
    subject: "Bevestig je aanmelding",
    intro: "Tik op de knop en elk nieuw artikel van de Mandarin Hero blog komt in je inbox.",
    ignore: "Niet aangemeld? Negeer deze mail, dan hoor je niets van ons.",
    confirm: "Bevestigen",
    ask: "Eén tik en elk nieuw artikel komt naar {email}.",
    done: "Je bent aangemeld. Het volgende artikel komt in je inbox.",
    expired: "Deze link is verlopen. Meld je opnieuw aan op de blog.",
    failed: "Dat lukte niet. Probeer de link over een minuut nog eens.",
    back: "Terug naar de blog",
  },
};

async function resend(method, path, body, headers = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://api.resend.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json", ...headers },
      body: body && JSON.stringify(body),
    });
    if (res.status !== 429 && res.status < 500) return res;
    await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
  }
  throw new Error(`Resend ${method} ${path.split("/")[1]} kept failing`);
}

async function subscribe(email, lang) {
  const segment = SEGMENTS[lang];
  const contact = encodeURIComponent(email);
  // Create is an upsert. Adding the segment and clearing "unsubscribed" covers someone signing up again.
  const steps = [
    ["POST", "/contacts", { email, unsubscribed: false, segments: [{ id: segment }] }],
    ["POST", `/contacts/${contact}/segments/${segment}`],
    ["PATCH", `/contacts/${contact}`, { unsubscribed: false }],
  ];
  for (const [method, path, body] of steps) {
    const res = await resend(method, path, body);
    // The path holds the address: only its first part is logged.
    if (!res.ok) throw new Error(`Resend ${method} ${path.split("/")[1]}: ${res.status}`);
  }
}

function sign(email, lang, expires) {
  return createHmac("sha256", process.env.BLOG_CONFIRM_SECRET).update(`${email}\n${lang}\n${expires}`).digest("base64url");
}

// The address and language a link (or its page's button) was signed for, while it's fresh.
function confirmed(params) {
  const email = String(params.get("email") || "");
  const lang = params.get("lang") === "nl" ? "nl" : "en";
  const expires = String(params.get("expires") || "");
  const sig = Buffer.from(String(params.get("sig") || ""));
  if (!process.env.BLOG_CONFIRM_SECRET || !(Number(expires) > Date.now())) return null;
  const good = Buffer.from(sign(email, lang, expires));
  return sig.length === good.length && timingSafeEqual(sig, good) ? { email, lang } : null;
}

async function sendConfirmation(email, lang) {
  if (!process.env.BLOG_CONFIRM_SECRET) throw new Error("BLOG_CONFIRM_SECRET is not set");
  const t = TEXT[lang];
  const expires = String(Date.now() + VALID_FOR_MS);
  const sig = sign(email, lang, expires);
  const link = `${SITE}/api/blog-subscribe?${new URLSearchParams({ email, lang, expires, sig })}`;
  const res = await resend(
    "POST",
    "/emails",
    {
      from: SENDER,
      reply_to: REPLY_TO,
      to: [email],
      subject: t.subject,
      html: `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#fffdf9;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#171717">
<div style="max-width:560px;margin:0 auto;padding:32px 24px">
  <p style="margin:0 0 24px;font-size:14px;font-weight:700;color:#2f6db3">Mandarin Hero blog</p>
  <p style="margin:0 0 28px;font-size:17px;line-height:1.55">${t.intro}</p>
  <a href="${link}" style="display:inline-block;background:#4a90d9;color:#fff;text-decoration:none;font-weight:700;padding:14px 28px;border-radius:999px">${t.confirm}</a>
  <p style="margin:40px 0 0;font-size:13px;line-height:1.5;color:#4a4a4a">${t.ignore}</p>
</div>
</body></html>`,
      text: `${t.intro}\n\n${t.confirm}: ${link}\n\n${t.ignore}\n`,
    },
    // One email even if a retry follows a send Resend did get.
    { "Idempotency-Key": `blog-confirm/${sig}` },
  );
  if (!res.ok) throw new Error(`Resend POST emails: ${res.status}`);
}

const escape = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// The page a confirmation link opens: its button, or how it went.
function page(lang, body) {
  const t = TEXT[lang];
  return new Response(
    `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Mandarin Hero blog</title></head>
<body style="margin:0;background:#fffdf9;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#171717">
<div style="max-width:560px;margin:0 auto;padding:48px 24px;font-size:17px;line-height:1.55">
  <p style="margin:0 0 24px;font-size:14px;font-weight:700;color:#2f6db3">Mandarin Hero blog</p>
  ${body}
  <p style="margin:40px 0 0;font-size:14px"><a href="${SITE}/blog/" style="color:#2f6db3">${t.back}</a></p>
</div>
</body></html>`,
    // The link's address and signature stay off other sites and out of caches.
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } },
  );
}

function askToConfirm({ email, lang }, params) {
  const t = TEXT[lang];
  const hidden = ["email", "lang", "expires", "sig"]
    .map((name) => `<input type="hidden" name="${name}" value="${escape(String(params.get(name)))}">`)
    .join("");
  return page(
    lang,
    `<p style="margin:0 0 24px">${escape(t.ask.replace("{email}", email))}</p>
  <form method="POST" action="/api/blog-subscribe">${hidden}<button type="submit" style="background:#4a90d9;color:#fff;border:0;font:inherit;font-weight:700;padding:14px 28px;border-radius:999px;cursor:pointer">${t.confirm}</button></form>`,
  );
}

const say = (lang, text) => page(lang, `<p style="margin:0;font-weight:700">${text}</p>`);
const langOf = (params) => (params.get("lang") === "nl" ? "nl" : "en");

export default async (req) => {
  const url = new URL(req.url);
  if (req.method === "GET") {
    const who = confirmed(url.searchParams);
    return who ? askToConfirm(who, url.searchParams) : say(langOf(url.searchParams), TEXT[langOf(url.searchParams)].expired);
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  let form;
  try {
    form = await req.formData();
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  // The confirmation page's button.
  if (form.get("sig") !== null) {
    const who = confirmed(form);
    if (!who) return say(langOf(form), TEXT[langOf(form)].expired);
    try {
      await subscribe(who.email, who.lang);
    } catch (e) {
      console.error(e.message);
      return say(who.lang, TEXT[who.lang].failed);
    }
    return say(who.lang, TEXT[who.lang].done);
  }

  // The sign-up form.
  const email = String(form.get("email") || "").trim().toLowerCase();
  const lang = langOf(form);
  const bot = String(form.get("company") || "") !== "";
  const valid = email.length <= 254 && EMAIL.test(email);

  let ok = valid;
  if (valid && !bot) {
    try {
      await sendConfirmation(email, lang);
    } catch (e) {
      console.error(e.message);
      ok = false;
    }
  }

  if ((req.headers.get("accept") || "").includes("application/json")) {
    return Response.json({ ok }, { status: ok ? 200 : valid ? 502 : 400 });
  }
  let back = "/blog/";
  try {
    const ref = new URL(req.headers.get("referer"));
    if (ref.host === url.host) back = ref.pathname;
  } catch {}
  return Response.redirect(new URL(`${back}#${ok ? "subscribed" : "subscribe-error"}`, req.url), 303);
};
