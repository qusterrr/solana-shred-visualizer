const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const html = readFileSync(join(__dirname, "../app/static/index.html"), "utf8");
const source = readFileSync(join(__dirname, "../app/static/app.js"), "utf8");

function startBrowser() {
    const requests = [];
    const plots = [];
    const layouts = [];
    const elements = new Map();
    const timers = [];
    const page = (rows, { hasOlder = false, hasNewer = false } = {}) => ({
        slots: rows.map(slot => ({ slot, first_arrival_us: 10_000_000 })),
        oldest_slot: rows.at(-1) ?? null,
        newest_slot: rows[0] ?? null,
        has_older: hasOlder,
        has_newer: hasNewer,
    });
    const context = vm.createContext({
        console: { error() {} },
        setInterval(callback) { timers.push(callback); },
        Plotly: {
            react(_chart, traces, layout) { plots.push(traces); layouts.push(layout); },
            purge() { plots.push([]); },
        },
        fetch(url) {
            return new Promise(resolve => {
                requests.push({
                    url,
                    reply(data, status) {
                        resolve({ ok: status < 400, status, json: async () => data });
                    },
                });
            });
        },
        document: {
            getElementById(id) {
                if (!elements.has(id)) {
                    elements.set(id, {
                        value: "",
                        classList: { toggle() {} },
                        addEventListener(event, handler) { this[event] = handler; },
                    });
                }
                return elements.get(id);
            },
        },
    });
    vm.runInContext(source, context);

    return {
        elements,
        plots,
        layouts,
        requests,
        timers,
        page,
        state(expression) { return vm.runInContext(expression, context); },
        async reply(url, data, status = 200) {
            const index = requests.findIndex(request => request.url === url);
            assert.ok(index >= 0, `Expected pending request for ${url}`);
            requests.splice(index, 1)[0].reply(data, status);
            await new Promise(resolve => setImmediate(resolve));
        },
    };
}

function slotData(slot) {
    return {
        slot,
        first_arrival_us: 10_000_000,
        arrivals: 0,
        fec_count: 0,
        observed_span_ms: 0,
        events: [],
        decode_threshold: 32,
        fec_analysis: [],
    };
}

function lookupSlot(browser, slot) {
    browser.elements.get("go-slot-input").value = String(slot);
    return browser.elements.get("go-slot-button").click();
}

test("toolbar has no slot dropdown, Follow selector, or Live current mode", () => {
    assert.doesNotMatch(html, /<select\b|\bFOLLOW\b|Live current/i);
    assert.match(html, /<button id="previous-button"[^>]*>Previous live slot<\/button>/);
    assert.match(html, /id="go-slot-input"\s+type="text"/);
});

test("late startup slot response cannot replace a manual historical slot", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30, 20]));
    const selection = lookupSlot(browser, 20);
    await browser.reply("/api/slots/20", slotData(20));
    await selection;
    await browser.reply("/api/slots/30", slotData(30));

    assert.equal(browser.state("selectedSlot"), 20);
    assert.equal(browser.state("currentData.slot"), 20);
    assert.equal(browser.plots.length, 1);
});

test("newer history action owns the page and its slot response", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30, 20]));
    const older = browser.elements.get("older-button");
    const newer = browser.elements.get("newer-button");

    const oldPage = older.click();
    const newPage = newer.click();
    await browser.reply("/api/slots?limit=100&after=30", browser.page([40]));
    await browser.reply("/api/slots?limit=100&before=20", browser.page([10]));
    await oldPage;
    assert.equal(browser.state("historyPage.newest_slot"), 30);

    const selection = lookupSlot(browser, 20);
    await browser.reply("/api/slots/20", slotData(20));
    await browser.reply("/api/slots/40", slotData(40));
    await Promise.all([newPage, selection]);
    assert.equal(browser.state("currentData.slot"), 20);
    assert.equal(browser.state("historyPage.newest_slot"), 30);
    assert.equal(browser.plots.length, 1);
});

test("CDF and Timeline render the API analysis and Timeline retains duplicate events", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30]));
    const event = { fec_set_index: 64, shred_type: "data", shred_index: 5, arrival_ms: 1 };
    const data = {
        ...slotData(30),
        arrivals: 2,
        fec_count: 1,
        events: [event, { ...event, arrival_ms: 2 }],
        fec_analysis: [{
            fec_set_index: 64,
            unique_recognized_shred_count: 32,
            cumulative_unique_points: [{ ...event, arrival_ms: 7, count: 32 }],
            decode_time_ms: 7,
        }],
    };
    await browser.reply("/api/slots/30", data);
    assert.equal(browser.plots[0][0].x.join(","), "7,220");
    assert.equal(browser.plots[0][0].y.join(","), "32,32");
    assert.deepEqual([...browser.plots[0][0].customdata[0]], [64, 5, "data"]);
    assert.equal(browser.plots[0].length, 1);
    assert.ok(browser.layouts[0].shapes.some(shape => shape.y0 === 32 && shape.y1 === 32));
    assert.ok(browser.layouts[0].annotations.some(item => item.text === "decode threshold (32)"));
    assert.doesNotMatch(browser.elements.get("view-help").textContent, /diamond/i);
    assert.equal(browser.elements.get("decode-legend").hidden, true);

    browser.elements.get("timeline-button").click();
    const timeline = browser.plots[1];
    assert.equal(timeline[2].marker.symbol, "diamond-open");
    assert.equal(browser.elements.get("decode-legend").hidden, false);
    assert.equal(timeline[0].x.join(","), "1,2");
    assert.equal(timeline[2].x.join(","), "7");
    assert.equal(timeline[2].y.join(","), "64");
});

test("an empty history displays NO DATA without a chart", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([]));
    await browser.reply("/api/health", { state: "no_data" });
    assert.equal(browser.elements.get("connection-status").textContent, "NO DATA");
    assert.equal(browser.state("currentData"), null);
    assert.match(browser.elements.get("navigation-status").textContent, /No retained slots/);
    assert.equal(browser.plots.length, 0);
});

test("Refresh discovers the first retained slot after an empty startup", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([]));
    const refresh = browser.elements.get("refresh-button").click();
    await browser.reply("/api/slots?limit=100", browser.page([20]));
    await browser.reply("/api/slots/20", slotData(20));
    await refresh;
    assert.equal(browser.state("historyPage.newest_slot"), 20);
    assert.equal(browser.state("selectedSlot"), 20);
});

test("health polling continues in history and labels the actual live slot", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30, 20]));
    await browser.reply("/api/slots/30", slotData(30));
    await browser.reply("/api/health", { state: "live", latest_slot: 30 });
    assert.equal(browser.elements.get("connection-status").textContent, "LIVE");

    const selection = lookupSlot(browser, 20);
    await browser.reply("/api/slots/20", slotData(20));
    await selection;
    assert.equal(browser.elements.get("connection-status").textContent, "LIVE · Slot 30");

    assert.equal(browser.timers.length, 1);
    for (const [health, label] of [
        [{ state: "live", latest_slot: 40 }, "LIVE \u00b7 Slot 40"],
        [{ state: "lagging" }, "INGEST LAG"],
        [{ state: "stale", last_arrival_age_ms: 5000 }, "STALE \u00b7 5.0s"],
        [{ state: "no_data" }, "NO DATA"],
    ]) {
        const poll = browser.timers[0]();
        assert.deepEqual(browser.requests.map(request => request.url), ["/api/health"]);
        await browser.reply("/api/health", health);
        await poll;
        assert.equal(browser.elements.get("connection-status").textContent, label);
        assert.equal(browser.state("selectedSlot"), 20);
        assert.equal(browser.plots.length, 2);
    }
});

test("direct lookup keeps Older and Newer anchored to the history page", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30, 20], { hasOlder: true }));
    await browser.reply("/api/slots/30", slotData(30));
    const input = browser.elements.get("go-slot-input");
    input.value = "7";
    const lookup = browser.elements.get("go-slot-button").click();
    await browser.reply("/api/slots/7", slotData(7));
    await lookup;
    assert.equal(browser.state("historyPage.oldest_slot"), 20);
    const older = browser.elements.get("older-button").click();
    await browser.reply("/api/slots?limit=100&before=20", browser.page([10, 7], { hasNewer: true }));
    await browser.reply("/api/slots/10", slotData(10));
    await older;
    const newer = browser.elements.get("newer-button").click();
    await browser.reply("/api/slots?limit=100&after=10", browser.page([30, 20], { hasOlder: true }));
    await browser.reply("/api/slots/20", slotData(20));
    await newer;
    assert.equal(browser.state("historyPage.oldest_slot"), 20);
    assert.equal(browser.state("historyPage.newest_slot"), 30);
});

test("invalid and missing slot inputs get inline feedback and preserve the chart", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30]));
    await browser.reply("/api/slots/30", slotData(30));
    const input = browser.elements.get("go-slot-input");
    const button = browser.elements.get("go-slot-button");
    const status = browser.elements.get("navigation-status");
    for (const value of ["", "-1", "5.5", "9007199254740993"]) {
        input.value = value;
        await button.click();
        assert.match(status.textContent, /valid whole slot/);
    }
    input.value = "20";
    const lookup = button.click();
    await browser.reply("/api/slots/20", {}, 404);
    await lookup;
    assert.match(status.textContent, /Slot 20 was not found/);
    assert.equal(browser.state("selectedSlot"), 30);
});

test("an expired selected slot is cleared and the page is revalidated", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30, 20]));
    await browser.reply("/api/slots/30", slotData(30));
    const lookup = lookupSlot(browser, 20);
    await browser.reply("/api/slots/20", slotData(20));
    await lookup;

    const refresh = browser.elements.get("refresh-button").click();
    await browser.reply("/api/slots/20", {}, 404);
    await browser.reply("/api/slots?limit=100&at=30", browser.page([30]));
    await refresh;
    assert.equal(browser.state("currentData"), null);
    assert.match(browser.elements.get("navigation-status").textContent, /no longer retained/);
});

test("an empty directional page gives boundary feedback and recovers after pruning", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30]));
    await browser.reply("/api/slots/30", slotData(30));

    const newer = browser.elements.get("newer-button").click();
    await browser.reply("/api/slots?limit=100&after=30", browser.page([]));
    await browser.reply("/api/slots?limit=100&at=30", browser.page([30]));
    await newer;
    const status = browser.elements.get("navigation-status");
    assert.equal(status.textContent, "No newer retained slots.");
    assert.equal(browser.state("selectedSlot"), 30);

    const older = browser.elements.get("older-button").click();
    await browser.reply("/api/slots?limit=100&before=30", browser.page([]));
    await browser.reply("/api/slots?limit=100&at=30", browser.page([]));
    await browser.reply("/api/slots?limit=100", browser.page([]));
    await older;
    assert.match(status.textContent, /No retained slots/);
    assert.equal(browser.state("historyPage.newest_slot"), null);
    assert.equal(browser.state("currentData"), null);
});

test("time picker sends UTC, shows the nearest observation and explains range boundaries", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30]));
    await browser.reply("/api/slots/30", slotData(30));
    browser.elements.get("observed-time-input").value = "1970-01-01T00:00:05";
    const button = browser.elements.get("go-time-button");
    const url = "/api/slots/nearest?observed_at=1970-01-01T00%3A00%3A05.000Z";
    const search = button.click();
    await browser.reply(url, { match: { slot: 20, range: "before", difference_us: 5_000_000 } });
    await browser.reply("/api/slots/20", slotData(20));
    await browser.reply("/api/slots?limit=100&at=20", browser.page([20], { hasNewer: true }));
    await search;
    assert.equal(browser.state("historyPage.newest_slot"), 20);
    assert.match(browser.elements.get("slot-observed-time").textContent, /00:00:10\.000 UTC/);
    const status = browser.elements.get("navigation-status");
    assert.match(status.textContent, /outside retained history/);
    const emptySearch = button.click();
    await browser.reply(url, { match: null });
    await emptySearch;
    assert.match(status.textContent, /No retained data for this time/);
});

test("history remains usable when stale and API failures appear inline", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30, 20]));
    await browser.reply("/api/slots/30", slotData(30));
    await browser.reply("/api/health", { state: "stale", last_arrival_age_ms: 5000 });
    const historical = lookupSlot(browser, 20);
    await browser.reply("/api/slots/20", slotData(20));
    await historical;
    assert.match(browser.elements.get("connection-status").textContent, /^STALE/);
    assert.equal(browser.state("selectedSlot"), 20);

    const poll = browser.timers.find(callback => callback.name === "refreshHealth")();
    await browser.reply("/api/health", {}, 503);
    await poll;
    assert.equal(browser.elements.get("connection-status").textContent, "OFFLINE");
    const refresh = browser.elements.get("refresh-button").click();
    await browser.reply("/api/slots/20", {}, 503);
    await refresh;
    assert.equal(browser.state("selectedSlot"), 20);
    assert.match(browser.elements.get("navigation-status").textContent, /Unable to load data/);
});

test("Previous uses the current API result independently of the history page", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30, 20]));
    await browser.reply("/api/slots/30", slotData(30));
    const button = browser.elements.get("previous-button");
    const previous = button.click();
    await browser.reply("/api/previous", slotData(35));
    await previous;
    assert.equal(browser.state("selectedSlot"), 35);
    assert.equal(browser.state("historyPage.newest_slot"), 30);
    const unavailable = button.click();
    await browser.reply("/api/previous", { slot: null });
    await unavailable;
    assert.equal(browser.state("selectedSlot"), 35);
    assert.match(browser.elements.get("navigation-status").textContent, /No previous observed slot/);
});

test("one-point CDF stays visible without a decode marker and extreme Density stays bounded", async () => {
    const browser = startBrowser();
    await browser.reply("/api/slots?limit=100", browser.page([30]));
    const event = { fec_set_index: 64, shred_type: "data", shred_index: 5, arrival_ms: 0 };
    const late = 100_000_000_000;
    await browser.reply("/api/slots/30", {
        ...slotData(30),
        observed_span_ms: late,
        events: [event, { ...event, arrival_ms: late }],
        fec_analysis: [{
            fec_set_index: 64,
            unique_recognized_shred_count: 1,
            cumulative_unique_points: [{ ...event, count: 1 }],
            decode_time_ms: null,
        }],
    });
    assert.equal(browser.plots[0].length, 1);
    assert.equal(browser.plots[0][0].x[0], 0);
    assert.ok(browser.plots[0][0].x[1] >= late);
    assert.equal(browser.plots[0][0].y.join(","), "1,1");

    browser.elements.get("timeline-button").click();
    assert.equal(browser.plots[1][2].x.length, 0);
    browser.elements.get("density-button").click();
    const density = browser.plots[2][0];
    assert.ok(density.x.length <= 1024);
    assert.equal(density.z[0].reduce((sum, count) => sum + count, 0), 2);
});
