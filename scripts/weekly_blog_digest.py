"""Email info@nuli.nl a weekly overview of the Mandarin Hero blog: what went out, what's scheduled.

Run every Monday morning by .github/workflows/weekly-blog-digest.yml. Lists the posts dated in the
past seven days (live on the site or not, emailed to subscribers or not) and every post scheduled
after now, and warns when nothing is scheduled for the coming week. Then each post's numbers from
PostHog (the site's page views and store taps, project 291632; POSTHOG_API_KEY, a personal key with
query read): views and store taps in the past seven days and in all, and where visitors came from.
The site keeps no cookies, so a view is a page load, not a person. --dry-run prints the email.
"""

import datetime
import glob
import html
import json
import os
import sys
import urllib.request
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.dirname(__file__))
from send_new_posts import BLOG, REPLY_TO, SITE, front_matter, resend, sent_names  # noqa: E402

TO = "info@nuli.nl"
SENDER = "Mandarin Hero blog <hello@mandarinhero.nuli.nl>"
AMS = ZoneInfo("Europe/Amsterdam")
WEEK = datetime.timedelta(days=7)
POSTHOG = "https://eu.posthog.com/api/projects/291632/query/"
STATS = """
SELECT trimRight(properties.$pathname, '/') AS path,
       countIf(event = '$pageview' AND timestamp > now() - INTERVAL 7 DAY),
       countIf(event = '$pageview'),
       countIf(event = 'store_click' AND timestamp > now() - INTERVAL 7 DAY),
       countIf(event = 'store_click'),
       topKIf(2)(properties.$referring_domain, event = '$pageview' AND properties.$referring_domain != 'mandarinhero.app')
FROM events
WHERE properties.$host = 'mandarinhero.app' AND properties.$pathname LIKE '/blog/%'
  AND event IN ('$pageview', 'store_click')
GROUP BY path
"""


def stats():
    """{path without the trailing slash: (views 7d, views, taps 7d, taps, [top sources])}, or None."""
    key = os.environ.get("POSTHOG_API_KEY")
    if not key:
        return None
    req = urllib.request.Request(POSTHOG, data=json.dumps({"query": {"kind": "HogQLQuery", "query": STATS}}).encode(),
                                 headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as res:
        return {row[0]: row[1:] for row in json.load(res)["results"]}


def source(domains):
    names = {"$direct": "direct", "www.google.com": "Google", "www.reddit.com": "Reddit", "www.bing.com": "Bing"}
    return ", ".join(names.get(d, d) for d in domains if d) or "–"


def posts():
    for path in sorted(glob.glob(f"{BLOG}/*.md")):
        slug = os.path.basename(path)[:-3]
        post = front_matter(path)
        if slug == "_index" or "date" not in post:
            continue
        date = datetime.datetime.fromisoformat(post["date"])
        if date.tzinfo is None:
            date = date.replace(tzinfo=datetime.timezone.utc)
        yield slug, post, date


def when(date):
    return date.astimezone(AMS).strftime("%a %d %b, %H:%M")


def main():
    dry = "--dry-run" in sys.argv
    now = datetime.datetime.now(datetime.timezone.utc)
    live = urllib.request.urlopen(f"{SITE}/sitemap.xml").read().decode()
    all_posts = sorted(posts(), key=lambda p: p[2])
    past = [p for p in all_posts if now - WEEK < p[2] <= now]
    upcoming = [p for p in all_posts if p[2] > now]
    # A dry run without the key can't ask Resend what was emailed.
    emailed = sent_names() if past and (not dry or os.environ.get("RESEND_API_KEY")) else set()

    def lang(post):
        return "NL" if post.get("lang") == "nl" else "EN"

    lines, rows = [], []
    lines.append("Posted this week")
    rows.append("<h2 style=\"font-size:18px;margin:24px 0 8px\">Posted this week</h2>")
    if not past:
        lines.append("  Nothing.")
        rows.append("<p>Nothing.</p>")
    for slug, post, date in past:
        status = ("live" if f"/blog/{slug}/" in live else "NOT LIVE YET") + ", " + (
            "emailed to subscribers" if f"Blog: {slug}" in emailed else "not emailed")
        url = f"{SITE}/blog/{slug}/"
        lines.append(f"  {when(date)}  [{lang(post)}] {post['title']}\n    {url} ({status})")
        rows.append(f"<p style=\"margin:0 0 12px\">{when(date)} · {lang(post)}<br>"
                    f"<a href=\"{url}\"><b>{html.escape(post['title'])}</b></a><br>"
                    f"<span style=\"color:#6a6a6a\">{status}</span></p>")

    lines.append("\nScheduled")
    rows.append("<h2 style=\"font-size:18px;margin:28px 0 8px\">Scheduled</h2>")
    if not any(d <= now + WEEK for _, _, d in upcoming):
        lines.append("  ⚠ Nothing scheduled for the coming week.")
        rows.append("<p style=\"color:#b3261e\"><b>⚠ Nothing scheduled for the coming week.</b></p>")
    if not upcoming:
        lines.append("  Nothing.")
        rows.append("<p>Nothing.</p>")
    for slug, post, date in upcoming:
        lines.append(f"  {when(date)}  [{lang(post)}] {post['title']}\n    /blog/{slug}/")
        rows.append(f"<p style=\"margin:0 0 12px\">{when(date)} · {lang(post)}<br>"
                    f"<b>{html.escape(post['title'])}</b><br><span style=\"color:#6a6a6a\">/blog/{slug}/</span></p>")

    numbers = stats()
    lines.append("\nViews per post (this week / all time; store taps the same)")
    rows.append("<h2 style=\"font-size:18px;margin:28px 0 8px\">Views per post</h2>")
    if numbers is None:
        lines.append("  No PostHog key (POSTHOG_API_KEY), so no numbers.")
        rows.append("<p>No PostHog key (POSTHOG_API_KEY), so no numbers.</p>")
    else:
        index = numbers.get("/blog", (0, 0, 0, 0, []))
        total7 = sum(v[0] for v in numbers.values())
        lines.append(f"  The whole blog: {total7} views this week (the post list itself {index[0]}).")
        rows.append(f"<p>The whole blog: <b>{total7}</b> views this week (the post list itself {index[0]}).</p>")
        table = []
        for slug, post, date in all_posts:
            if date > now:
                continue
            v7, v, s7, s, refs = numbers.get(f"/blog/{slug}", (0, 0, 0, 0, []))
            table.append((v7, v, s7, s, refs, slug, post))
        table.sort(key=lambda x: (x[0], x[1]), reverse=True)
        cells = []
        for v7, v, s7, s, refs, slug, post in table:
            lines.append(f"  {v7:>4} / {v:<5} taps {s7}/{s}  [{lang(post)}] {post['title'][:60]}  ({source(refs)})")
            cells.append(f"<tr><td style=\"padding:4px 8px 4px 0\"><a href=\"{SITE}/blog/{slug}/\">"
                         f"{html.escape(post['title'])}</a> <span style=\"color:#6a6a6a\">{lang(post)}</span></td>"
                         f"<td align=\"right\"><b>{v7}</b></td><td align=\"right\">{v}</td>"
                         f"<td align=\"right\">{s7} / {s}</td><td style=\"padding-left:8px;color:#6a6a6a\">"
                         f"{html.escape(source(refs))}</td></tr>")
        rows.append("<table style=\"border-collapse:collapse;font-size:13px\"><tr style=\"color:#6a6a6a\">"
                    "<td>Post</td><td align=\"right\">Week</td><td align=\"right\">All</td>"
                    "<td align=\"right\">Store taps</td><td style=\"padding-left:8px\">From</td></tr>"
                    + "".join(cells) + "</table>")
        lines.append("  A view is a page load (the site keeps no cookies), not a person.")
        rows.append("<p style=\"font-size:12px;color:#6a6a6a\">A view is a page load (the site keeps no cookies), "
                    "not a person. Store taps: week / all time.</p>")

    week = now.astimezone(AMS).strftime("%d %b %Y")
    subject = f"Blog this week: {len(past)} posted, {len(upcoming)} scheduled ({week})"
    text = "\n".join(lines) + "\n"
    body = ("<!doctype html><html><body style=\"font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;"
            "color:#171717;max-width:560px;margin:0 auto;padding:24px;font-size:15px;line-height:1.45\">"
            + "".join(rows) + "<p style=\"margin-top:32px;font-size:12px;color:#6a6a6a\">Times are Amsterdam. "
            "Sent every Monday by the nuli repo's weekly-blog-digest workflow.</p></body></html>")
    if dry:
        print(subject + "\n\n" + text)
        return
    resend("POST", "/emails", {"from": SENDER, "to": [TO], "reply_to": REPLY_TO,
                               "subject": subject, "html": body, "text": text})
    print(f"Sent to {TO}: {subject}")


if __name__ == "__main__":
    main()
