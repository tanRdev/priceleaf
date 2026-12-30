import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";

const root = resolve("build/priceleaf-web/public");
const config = JSON.parse(await readFile("site.vercel.json", "utf8"));
const headers = Object.fromEntries(
  config.headers[0].headers.map(({ key, value }) => [key, value]),
);
const types = {
  ".html": "text/html",
  ".mjs": "text/javascript",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".csv": "text/csv",
  ".svg": "image/svg+xml",
};

test("catalog review and export stay in the browser", async (t) => {
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, "http://127.0.0.1").pathname;
      const file = resolve(root, "." + (path === "/" ? "/index.html" : path));
      if (request.method !== "GET" || !file.startsWith(root + sep))
        throw new Error("Invalid request");
      const data = await readFile(file);
      response
        .writeHead(200, {
          ...headers,
          "Content-Type": types[extname(file)] ?? "application/octet-stream",
        })
        .end(data);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => new Promise((done) => server.close(done)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch(
    process.env.PRICELEAF_CHROME
      ? { executablePath: process.env.PRICELEAF_CHROME }
      : {},
  );
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const violations = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol === "blob:") return;
    if (
      url.origin !== origin ||
      request.method() !== "GET" ||
      url.search ||
      !(
        ["/", "/app.mjs", "/pdf.mjs", "/styles.css"].includes(url.pathname) ||
        url.pathname.startsWith("/assets/") ||
        url.pathname.startsWith("/vendor/")
      )
    )
      violations.push(request.method() + " " + request.url());
  });
  page.on("pageerror", (error) => violations.push(error.message));
  page.on("console", (message) => {
    if (/content security policy/i.test(message.text()))
      violations.push(message.text());
  });
  await page.goto(origin);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    390,
  );
  // Replacing a selection with an invalid file must never silently reuse the
  // previous catalog or price sheet. Keep the other valid selection intact.
  const sampleFiles = {
    pdf: "web/assets/example-catalog.pdf",
    csv: "web/assets/price-template.csv",
  };
  for (const kind of ["pdf", "csv"]) {
    const other = kind === "pdf" ? "csv" : "pdf";
    await page.locator("#" + other + "-input").setInputFiles(sampleFiles[other]);
    const input = page.locator("#" + kind + "-input");
    await input.setInputFiles(sampleFiles[kind]);
    assert.equal(await page.locator("#continue").isEnabled(), true);
    await input.setInputFiles({ name: "empty." + kind, mimeType: "", buffer: Buffer.alloc(0) });
    assert.equal(await page.locator("#error").isVisible(), true);
    assert.equal(await page.locator("#continue").isEnabled(), false);
    assert.equal(await input.inputValue(), "");
    assert.equal(await page.locator("#" + kind + "-name").textContent(), "Drop a file or click to choose");
    assert.equal(await page.locator("#" + other + "-name").textContent(), sampleFiles[other].split("/").at(-1));
    await input.setInputFiles(sampleFiles[kind]);
    assert.equal(await page.locator("#continue").isEnabled(), true);
    assert.equal(await page.locator("#error").isVisible(), false);
  }
  await page
    .locator("#pdf-input")
    .setInputFiles("web/assets/example-catalog.pdf");
  await page.locator("#csv-input").setInputFiles({
    name: "price-sheet.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "sku,old_price,new_price\nNL-001,99.00,13.50\nNL-002,12.00,14.00\nNL-003,8.50,9.25\n",
    ),
  });
  await page.getByRole("button", { name: "Continue" }).click();
  await page
    .getByRole("button", { name: "Check changes", exact: true })
    .click();
  await page.getByText("2 of 3 changes ready").waitFor();
  assert.equal(await page.locator("#verify").isEnabled(), false);
  await page
    .getByRole("textbox", { name: "Row 1 current price" })
    .fill("12.00");
  await page.getByRole("button", { name: "Check again" }).click();
  await page.getByText("3 of 3 changes ready").waitFor();
  await page.getByRole("button", { name: "Verify and prepare PDF" }).click();
  await page.getByRole("heading", { name: "Your catalog is ready" }).waitFor();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Download verified PDF" }).click(),
  ]);
  assert.equal(download.suggestedFilename(), "example-catalog-updated.pdf");
  assert.match(
    (await readFile(await download.path())).subarray(0, 8).toString(),
    /^%PDF-/,
  );
  const [reportDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Download change report" }).click(),
  ]);
  const report = await readFile(await reportDownload.path(), "utf8");
  assert.match(report, /NL-001,12\.00,13\.50,1/);

  // The original and revised output are inspected independently of the app's
  // verification result: compare every rendered text item against expectations.
  const readText = async (bytes) => page.evaluate(async (data) => {
    const { openPDF, indexPDF } = await import("/pdf.mjs");
    const pdf = await openPDF(Uint8Array.from(data));
    try {
      return (await indexPDF(pdf)).map(({ items }) => items.map((item) => ({
        text: item.str.trim(), x: item.transform[4], y: item.transform[5],
      })));
    } finally {
      await pdf.loadingTask.destroy();
    }
  }, [...bytes]);
  const fixture = await PDFDocument.create();
  const font = await fixture.embedFont(StandardFonts.Helvetica);
  const catalogPage = fixture.addPage([600, 800]);
  const untouched = fixture.addPage([600, 800]);
  for (const [text, x, y] of [
    ["SKU-A", 30, 700], ["17.00", 145, 700],
    ["SKU-B", 300, 700], ["12.00", 450, 700],
    ["SKU-C", 30, 600], ["22.00", 145, 600],
    ["SKU-D", 30, 500], ["4.00", 145, 500], ["In stock", 180, 500],
    ["SKU-E", 30, 400], ["Out of stock", 145, 400], ["SKU-F", 300, 400], ["11.00", 450, 400],
    ["SKU-G", 30, 300], ["SKU-H", 300, 300], ["15.00", 450, 300],
    ["SKU-I", 30, 200], ["Widget", 145, 200], ["16.00", 450, 200],
  ]) catalogPage.drawText(text, { x, y, font, size: 12 });
  untouched.drawText("Unchanged page", { x: 30, y: 700, font, size: 12 });
  const fixtureBytes = Buffer.from(await fixture.save({ useObjectStreams: false }));
  const before = await readText(fixtureBytes);
  const resetWorkspace = async () => {
    await page.getByRole("button", { name: "Start over" }).click();
    // Reset waits for the previous PDF worker to finish tearing down. Unlike a
    // user's file picker, setInputFiles can dispatch changes to hidden or inert
    // inputs, so synchronize with the actual ready-to-upload state first.
    await page.getByRole("heading", { name: "Add your files" }).waitFor();
    await page.locator("#editor:not([inert])").waitFor({ state: "visible" });
    await page.locator("#busy").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#continue").isEnabled(), false);
    assert.equal(await page.locator("#pdf-input").inputValue(), "");
    assert.equal(await page.locator("#csv-input").inputValue(), "");
  };
  const startReview = async (csv) => {
    await resetWorkspace();
    await page.locator("#pdf-input").setInputFiles({
      name: "two-column.pdf", mimeType: "application/pdf", buffer: fixtureBytes,
    });
    await page.locator("#csv-input").setInputFiles({
      name: "two-column.csv", mimeType: "text/csv", buffer: Buffer.from(csv),
    });
    assert.equal(await page.locator("#pdf-name").textContent(), "two-column.pdf");
    assert.equal(await page.locator("#csv-name").textContent(), "two-column.csv");
    assert.equal(await page.locator("#continue").isEnabled(), true);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Check changes", exact: true }).click();
  };
  const exportFile = async () => {
    await page.getByRole("button", { name: "Verify and prepare PDF" }).click();
    await page.getByRole("heading", { name: "Your catalog is ready" }).waitFor();
    const [result] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("link", { name: "Download verified PDF" }).click(),
    ]);
    return readText(await readFile(await result.path()));
  };
  // Regression: B is NOT in the sheet. A's stale old price matches B alone;
  // the app must not silently identify B as A (even when the price is unique).
  await startReview("sku,old_price,new_price\nSKU-A,12.00,13.50\nSKU-C,22.00,23.50\n");
  await page.getByText("1 of 2 changes ready").waitFor();
  await page.getByText(/Multiple price fields share this baseline/).waitFor();
  assert.equal(await page.locator("#verify").isEnabled(), false);
  await page.getByRole("button", { name: "Skip this change" }).click();
  await page.getByText("1 of 1 changes ready · 1 skipped").waitFor();
  const expected = structuredClone(before);
  expected[0].find((item) => item.text === "22.00").text = "23.50";
  assert.deepEqual(await exportFile(), expected);
  const [reviewDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Download review log" }).click(),
  ]);
  const reviewCsv = await readFile(await reviewDownload.path(), "utf8");
  assert.match(reviewCsv, /1,SKU-A,12\.00,13\.50,1,skipped,Multiple price fields share this baseline/);
  assert.match(reviewCsv, /2,SKU-C,22\.00,23\.50,1,applied,Verified/);
  await page.getByText(/1 skipped\. The review log includes every record/).waitFor();

  // Explicit bounds restore the valid operation and preserve the other column.
  await startReview("sku,old_price,new_price,price_left,price_right\nSKU-A,17.00,18.00,140,210\n");
  await page.getByText("1 of 1 changes ready").waitFor();
  const bounded = structuredClone(before);
  bounded[0].find((item) => item.text === "17.00").text = "18.00";
  assert.deepEqual(await exportFile(), bounded);

  // A supplied bound is not permission to cross a known neighboring SKU.
  await startReview("sku,old_price,new_price,price_left,price_right\nSKU-A,12.00,13.50,440,500\nSKU-B,12.00,14.00,440,500\n");
  await page.getByText("1 of 2 changes ready").waitFor();
  assert.equal(await page.locator("#verify").isEnabled(), false);

  // Export must still refuse text that no longer fits in its original space.
  await startReview("sku,old_price,new_price\nSKU-D,4.00,1234567.00\n");
  await page.getByText("1 of 1 changes ready").waitFor();
  await page.getByRole("button", { name: "Verify and prepare PDF" }).click();
  await page.getByText("A new price does not fit in its original space.").waitFor();
  assert.equal(await page.locator("#pdf-download").getAttribute("href"), null);

  // The only matching price on a baseline can still belong to an unknown
  // neighboring product (including a row whose first product is out of stock).
  // Never export such a match by default; let the user review explicit bounds.
  for (const csv of [
    "sku,old_price,new_price\nSKU-E,11.00,12.50\n",
    "sku,old_price,new_price\nSKU-G,15.00,16.50\n",
  ]) {
    await startReview(csv);
    await page.getByText("0 of 1 changes ready").waitFor({ timeout: 4000 });
    await page.getByText(/Intervening text fields make this price ambiguous/).waitFor();
    assert.equal(await page.locator("#verify").isEnabled(), false);
    assert.equal(await page.locator("#pdf-download").getAttribute("href"), null);
  }

  // A genuine direct match to the neighboring code still works.
  await startReview("sku,old_price,new_price\nSKU-F,11.00,12.50\n");
  await page.getByText("1 of 1 changes ready").waitFor();
  const neighbor = structuredClone(before);
  neighbor[0].find((item) => item.text === "11.00").text = "12.50";
  assert.deepEqual(await exportFile(), neighbor);

  // One-word product descriptions also get conservative treatment if they
  // cannot be distinguished from codes. Explicit selection preserves usability.
  await startReview("sku,old_price,new_price\nSKU-I,16.00,17.00\n");
  await page.getByText("0 of 1 changes ready").waitFor();
  await page.getByRole("combobox", { name: "Price field to bound" }).selectOption({ label: await page.getByRole("option", { name: /^16\.00 ·/ }).textContent() });
  await page.getByRole("button", { name: "Use selected price bounds" }).click();
  await page.getByText("1 of 1 changes ready").waitFor();
  const explicit = structuredClone(before);
  explicit[0].find((item) => item.text === "16.00").text = "17.00";
  assert.deepEqual(await exportFile(), explicit);

  // Same operation with explicit visual selection rather than editing the CSV.
  await startReview("sku,old_price,new_price\nSKU-A,17.00,18.00\n");
  await page.getByText("0 of 1 changes ready").waitFor();
  await page.getByRole("combobox", { name: "Price field to bound" }).selectOption({ label: await page.getByRole("option", { name: /^17\.00 ·/ }).textContent() });
  await page.getByRole("button", { name: "Use selected price bounds" }).click();
  await page.getByText("1 of 1 changes ready").waitFor();
  assert.deepEqual(await exportFile(), bounded);
  assert.deepEqual(
    await page.evaluate(() => [
      document.cookie,
      localStorage.length,
      sessionStorage.length,
    ]),
    ["", 0, 0],
  );
  await resetWorkspace();
  assert.equal(await page.locator("#pdf-download").getAttribute("href"), null);
  assert.equal(await page.locator("#review-download").getAttribute("href"), null);
  assert.deepEqual(violations, []);
});
