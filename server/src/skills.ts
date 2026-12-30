import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";

/**
 * dir の下の <スキル名>/SKILL.md を読む。中身は配るたびにファイルから読み、ここで読んだときと違えばエラーになる。
 * 不備のあるスキルは、既定では警告だけで飛ばされ、配れていないことに気づきにくいので、エラーにする
 */
export async function readSkills(dir: string): Promise<SkillCatalog> {
  const skills = await loadSkills(dir, { strict: true });
  if (skills.entries.length === 0) {
    throw new Error(`${dir} の下にスキルが無い`);
  }
  return skills;
}
