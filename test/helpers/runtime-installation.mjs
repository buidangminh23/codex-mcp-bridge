import fs from "node:fs";
import path from "node:path";

export async function copyTestInstallation(root, destination) {
  async function copyTree(from, to) {
    if (process.platform !== "win32") return fs.promises.cp(from, to, { recursive: true });
    fs.mkdirSync(to, { recursive: true });
    for (const item of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, item.name);
      const target = path.join(to, item.name);
      if (item.isDirectory()) await copyTree(source, target);
      else if (item.isFile() && !/\.(?:exe|dll|node)$/i.test(item.name)) fs.writeFileSync(target, fs.readFileSync(source));
      else await fs.promises.cp(source, target);
    }
  }
  await copyTree(path.join(root, "src"), path.join(destination, "src"));
  fs.copyFileSync(path.join(root, "package.json"), path.join(destination, "package.json"));
  await copyTree(path.join(root, "node_modules"), path.join(destination, "node_modules"));
}
