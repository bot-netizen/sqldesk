import fs from "fs";
import path from "path";

/*
  Less 3 does the arithmetic in `grid-column: 1 / -1`: it divides, and the
  page gets `grid-column: -1`, which puts the item in the last column instead
  of across the row. Nothing fails; a form's Name field just ends up in a
  narrow column at the right, which is how the data source page found it.

  Write such a placement escaped, `grid-column: ~"1 / -1"`, or with `span`.
*/

const ROOT = path.join(__dirname, "..", "..");

function lessFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : lessFiles(full);
    }
    return entry.name.endsWith(".less") ? [full] : [];
  });
}

describe("grid placements in the stylesheets", () => {
  test("are never left for Less to divide", () => {
    const divided = [];
    lessFiles(ROOT).forEach((file) => {
      fs.readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/^\s*grid-(column|row|area)(-start|-end)?\s*:\s*[^~"'`;]*\//.test(line)) {
            divided.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
          }
        });
    });

    expect(divided).toEqual([]);
  });
});
