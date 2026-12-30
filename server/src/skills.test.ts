import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { readSkills } from "./skills.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tre-skills-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeSkill(folder: string, file: string, name: string) {
  mkdirSync(join(dir, folder));
  writeFileSync(
    join(dir, folder, file),
    `---\nname: ${name}\ndescription: 試し\n---\n\n本文\n`,
  );
}

test("フォルダの下のスキルを読む", async () => {
  writeSkill("skill-a", "SKILL.md", "skill-a");
  const { entries } = await readSkills(dir);
  expect(entries.map((skill) => skill.uri)).toEqual([
    "skill://skill-a/SKILL.md",
  ]);
});

test("不備のあるスキルが混じっていたら、飛ばさずにエラーにする", async () => {
  writeSkill("skill-a", "SKILL.md", "skill-a");
  writeSkill("skill-b", "SKILL.md", "other-name");
  await expect(readSkills(dir)).rejects.toThrow("skill-b");
});

test("スキルが 1 つも無ければ、エラーにする", async () => {
  writeSkill("skill-a", "skills.md", "skill-a");
  await expect(readSkills(dir)).rejects.toThrow("スキルが無い");
});
