/**
 * WCAG 2.4.2 Page Titled: every route sets its own title. Server pages export
 * `metadata` themselves; client pages ("use client" can't export metadata) get
 * it from a sibling layout.js. app/layout.js adds the " · Wheely Useful Utils!"
 * suffix through its title template.
 */
const fs = require("fs");
const path = require("path");

const APP = path.resolve(__dirname, "../../app");

function pages(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== "api") out.push(...pages(full));
    else if (entry.name === "page.js") out.push(full);
  }
  return out;
}

function titleFor(page) {
  for (const file of [page, path.join(path.dirname(page), "layout.js")]) {
    if (!fs.existsSync(file)) continue;
    const match = fs.readFileSync(file, "utf8").match(/export const metadata = \{[^}]*?\btitle: "([^"]+)"/s);
    if (match) return match[1];
  }
  return null;
}

const rel = (p) => path.relative(path.resolve(APP, ".."), p);
const routes = pages(APP).filter((p) => rel(p) !== "app/page.js");

describe("page titles", () => {
  it("finds the app's pages", () => {
    expect(routes.length).toBeGreaterThan(20);
  });

  it.each(routes.map(rel))("%s has its own title", (page) => {
    const title = titleFor(path.resolve(APP, "..", page));
    expect(title).toEqual(expect.any(String));
    expect(title).not.toMatch(/Wheely Useful Utils|Spin the Wheel!/); // the template adds the site name
  });

  it("the root layout adds the site name through a title template", () => {
    const layout = fs.readFileSync(path.join(APP, "layout.js"), "utf8");
    expect(layout).toMatch(/template: "%s · Wheely Useful Utils!"/);
  });
});
