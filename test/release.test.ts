import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// 发版只在推 v* 标签时由工作流执行，本地跑不了真实发布：这里对着工作流文件核对规则。
// 不引入 YAML 库：工作流是手写的固定缩进，按步骤切开就够用。

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");

/** 工作流的每一步（以 `- name:`、`- uses:` 或 `- run:` 开始的那一段）。 */
function steps(): string[] {
  const out: string[] = [];
  for (const line of workflow.split("\n")) {
    if (/^ {6}- (name|uses|run):/.test(line)) out.push("");
    if (out.length > 0) out[out.length - 1] += `${line}\n`;
  }
  return out;
}

/** 执行 `gh release create` 的那一步（按命令所在行找）。 */
const releaseStep = (): string => {
  const found = steps().filter((step) => step.includes("gh release create"));
  expect(found).toHaveLength(1);
  return found[0]!;
};

describe("release workflow", () => {
  test("标签去掉 v 必须等于 package.json 的 version：工作流里那条比较就是这个规则", () => {
    expect(workflow).toMatch(/tag="\$\{GITHUB_REF_NAME#v\}"/);
    const check = steps().find((step) => step.includes("does not match package.json version"));
    expect(check).toBeDefined();
    // 版本号来自 package.json，比较不等就 exit 1。
    expect(check).toMatch(/node -p "require\('\.\/package\.json'\)\.version"/);
    expect(check).toContain("exit 1");
  });

  test("版本号带 -（预发布）时传 --prerelease，否则不传：工作流里那条 node -p 就是这个规则", () => {
    const expression = /node -p "([^"]*includes\('-'\)[^"]*)"/.exec(releaseStep())?.[1];
    expect(expression).toBeDefined();
    // 在一个临时目录里原样执行这条表达式，只换 package.json 的版本号。
    const dir = mkdtempSync(join(tmpdir(), "herdr-release-"));
    try {
      const flagFor = (version: string): string => {
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version }));
        return execFileSync(process.execPath, ["-p", expression!], { cwd: dir, encoding: "utf8" }).trim();
      };
      expect(flagFor("0.4.0")).toBe("");
      expect(flagFor("1.2.3")).toBe("");
      expect(flagFor("0.5.0-rc.1")).toBe("--prerelease");
      expect(flagFor("1.0.0-beta.2")).toBe("--prerelease");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(releaseStep()).toContain("--prerelease");
  });

  test("上传两个附件：带版本号的产物和固定名 herdr-feishu.tgz", () => {
    const step = releaseStep();
    // 带版本号的产物来自 `npm pack`：herdr-feishu-<version>.tgz。
    expect(step).toMatch(/tarball="herdr-feishu-\$\(node -p/);
    // 同一文件的副本，固定名指向 latest。
    expect(step).toContain("herdr-feishu.tgz");
    // 两个都作为附件传给 gh release create。
    expect(step).toMatch(/gh release create "\$GITHUB_REF_NAME" "\$tarball" herdr-feishu\.tgz/);
  });

  test("只用内置 GITHUB_TOKEN：没有 NPM_TOKEN、id-token、provenance 或 npm publish", () => {
    expect(workflow).not.toMatch(/npm publish/);
    expect(workflow).not.toMatch(/secrets\./);
    expect(workflow).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|id-token|--provenance/);
    const withToken = steps().filter((step) => /GH_TOKEN|github\.token/.test(step));
    expect(withToken).toEqual([releaseStep()]);
  });
});
