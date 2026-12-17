// dsh-usage-stats — 版本与文档元数据一致性用例（SPEC §8）。
// 守卫 package.json、CHANGELOG、中英文 README 与 LICENSE 之间的版本、链接和文件引用。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const pkg = JSON.parse(read("package.json"));

test("package.json：版本为语义化版本，许可与 LICENSE 一致", { timeout: 5000 }, () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.license, "MIT");
  assert.match(read("LICENSE"), /^MIT License/);
});

test("CHANGELOG：最新版本段落与 package.json 版本一致并带日期", { timeout: 5000 }, () => {
  const changelog = read("CHANGELOG.md");
  const versions = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})$/gm)];
  assert.ok(versions.length > 0, "CHANGELOG 应包含版本段落");
  assert.equal(versions[0][1], pkg.version, "CHANGELOG 首个版本段落应为当前版本");
  assert.ok(changelog.includes(`[${pkg.version}]: `), "CHANGELOG 应包含当前版本的链接定义");
});

test("README 中英文：版本号与安装包地址与 package.json 一致", { timeout: 5000 }, () => {
  const zh = read("README.md");
  const en = read("README.en.md");
  assert.ok(zh.includes(`**当前版本**：${pkg.version}`), "中文 README 当前版本应与 package.json 一致");
  assert.ok(en.includes(`**Current version**: ${pkg.version}`), "英文 README 当前版本应与 package.json 一致");
  const tarball = `archive/refs/tags/v${pkg.version}.tar.gz`;
  assert.ok(zh.includes(tarball), "中文 README 安装地址应指向当前版本 tag");
  assert.ok(en.includes(tarball), "英文 README 安装地址应指向当前版本 tag");
});

test("文档与清单引用：README 本地链接与 package.json 文件列表均存在", { timeout: 5000 }, () => {
  for (const rel of ["CHANGELOG.md", "LICENSE", "SPEC.md", "ROADMAP.md", "README.en.md", "cordis.patch.yml"]) {
    assert.ok(existsSync(join(ROOT, rel)), `缺少文件 ${rel}`);
  }
  for (const rel of pkg.files) {
    assert.ok(existsSync(join(ROOT, rel)), `package.json files 中的 ${rel} 不存在`);
  }
  assert.ok(existsSync(join(ROOT, pkg.main)), `package.json main 指向的 ${pkg.main} 不存在`);
  for (const target of Object.values(pkg.exports)) {
    if (typeof target === "string" && target !== "./package.json") {
      assert.ok(existsSync(join(ROOT, target)), `package.json exports 指向的 ${target} 不存在`);
    }
  }
  for (const file of ["README.md", "README.en.md"]) {
    const text = read(file);
    for (const match of text.matchAll(/\]\(([^)]+)\)/g)) {
      const link = match[1];
      if (/^https?:/.test(link) || link.startsWith("#")) continue;
      const target = link.split("#")[0];
      if (!target) continue;
      assert.ok(existsSync(join(ROOT, target)), `${file} 中的本地链接目标不存在：${link}`);
    }
  }
});
