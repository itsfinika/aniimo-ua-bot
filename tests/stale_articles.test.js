/**
 * A scheduled run must not draft old articles that show up under new links.
 *
 * On 4 Dec 2026 AniimoTools rebuilt its RSS and two months of patch notes and
 * guides arrived as "new". The source had only seeded rows, which carry no
 * date, so the article-date gate had nothing to compare against and every item
 * went to moderation.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { Database } from "../database.js";
import { CollectionMode, collectorDefinition, draftCandidate, listingEntry } from "../services/collectors/base.js";
import { BaseNewsCollector, isArticleOlderThan } from "../services/collectors/runner.js";

const NOW = Date.parse("2026-12-04T09:00:00Z");

const DEFINITION = collectorDefinition({
  collector_id: "test_source",
  source_type: "test_source",
  title_key: "collectors.bluesky.title",
  button_key: "buttons.collector_bluesky",
});

const DATES = {
  fresh: "2026-12-03T00:00:00+00:00",
  date_only_fresh: "2026-12-02",
  old: "2026-10-05T00:00:00+00:00",
  date_only_old: "2026-11-20",
  undated: null,
};

class StubCollector extends BaseNewsCollector {
  static definition = DEFINITION;

  constructor({ config, db }) {
    super({ config, db, bot: null });
    this.now = () => NOW;
    this.drafted = [];
  }

  async fetchListing() {
    return Object.keys(DATES).map((key) => listingEntry(key, null));
  }

  async parseEntry(entry) {
    return draftCandidate({
      source_id: entry.dedup_key,
      source_url: `https://example.com/${entry.dedup_key}`,
      title: `Item ${entry.dedup_key}`,
      body_text: "body",
      source_name: "Test Source",
      username: "tester",
      original_text: "original",
      article_date: DATES[entry.dedup_key],
    });
  }

  // Skips Gemini and Telegram but records the item the way the real one does.
  async createModerationSubmissions(candidate) {
    this.drafted.push(candidate.source_id);
    await this.db.markSourceSeen({
      source_type: DEFINITION.source_type,
      source_id: candidate.source_id,
      source_url: candidate.source_url,
      title: candidate.title,
      article_date: candidate.article_date,
      outcome: "queued",
    });
    return true;
  }

  missingGeminiWarning() {
    return "no gemini";
  }
}

let dir;
let db;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "aniimo-stale-"));
  db = new Database(path.join(dir, "bot.db"));
  await db.init();
  // Like AniimoTools on 4 Dec: seeded long ago, no dated row at all.
  await db.markSourceSeen({
    source_type: "test_source",
    source_id: "seeded-1",
    source_url: "",
    title: null,
    article_date: null,
    outcome: "seeded",
  });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function collector() {
  return new StubCollector({ config: { gemini_api_key: "key", enable_cross_source_dedup: false }, db });
}

it("drafts only recent items on a scheduled run and marks the old ones seen", async () => {
  const subject = collector();

  const stats = await subject.runOnce(CollectionMode.SCHEDULED_SINCE_LAST);

  expect(subject.drafted).toEqual(["fresh", "date_only_fresh", "undated"]);
  expect(stats.stale).toBe(2);
  expect(await db.isSourceSeen("test_source", "old")).toBe(true);
  expect(await db.isSourceSeen("test_source", "date_only_old")).toBe(true);
});

it("does not reconsider stale items on the next tick", async () => {
  await collector().runOnce(CollectionMode.SCHEDULED_SINCE_LAST);

  const second = collector();
  const stats = await second.runOnce(CollectionMode.SCHEDULED_SINCE_LAST);

  expect(second.drafted).toEqual([]);
  expect(stats.stale).toBe(0);
});

it("keeps stale items out of the weekly report numbers", async () => {
  await collector().runOnce(CollectionMode.SCHEDULED_SINCE_LAST);

  const activity = await db.collectActivity({ since: "1970-01-01T00:00:00+00:00" });
  const outcomes = Object.fromEntries(activity.seen.map((row) => [row.outcome, row.total]));
  // The report counts only queued and unknown rows as found.
  expect(outcomes.stale).toBe(2);
  expect(outcomes.queued).toBe(3);
});

it("leaves a manual run free to pick an old article", async () => {
  const subject = collector();

  await subject.runOnce(CollectionMode.MANUAL_LATEST);

  expect(subject.drafted).toEqual(["fresh"]);
  // MANUAL_LATEST takes the first unseen entry; the cutoff is not applied, so
  // an old article is still reachable through /fetch_news when it is the only one.
  const onlyOld = collector();
  onlyOld.fetchListing = async () => [listingEntry("old", null)];
  await onlyOld.runOnce(CollectionMode.MANUAL_LATEST);
  expect(onlyOld.drafted).toEqual(["old"]);
});

it("treats unknown and unparsable dates as not stale", () => {
  const cutoff = NOW - 3 * 24 * 60 * 60 * 1000;
  expect(isArticleOlderThan(null, cutoff)).toBe(false);
  expect(isArticleOlderThan("", cutoff)).toBe(false);
  expect(isArticleOlderThan("not a date", cutoff)).toBe(false);
  expect(isArticleOlderThan("2026-10-05", cutoff)).toBe(true);
  expect(isArticleOlderThan("2026-12-04T08:00:00+08:00", cutoff)).toBe(false);
});
