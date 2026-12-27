import fs from "node:fs";
import path from "node:path";

export async function copyTestInstallation(root, destination) {
  function listCopies(from, to, files) {
    fs.mkdirSync(to, { recursive: true });
    for (const item of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, item.name);
      const target = path.join(to, item.name);
      if (item.isDirectory()) listCopies(source, target, files);
      else files.push({ source, target, buffered: item.isFile() && !/\.(?:exe|dll|node)$/i.test(item.name) });
    }
  }
  async function copyTree(from, to) {
    if (process.platform !== "win32") return fs.promises.cp(from, to, { recursive: true });
    const files = [];
    listCopies(from, to, files);
    const copy = async () => {
      while (files.length) {
        const { source, target, buffered } = files.pop();
        if (buffered) await fs.promises.writeFile(target, await fs.promises.readFile(source));
        else await fs.promises.cp(source, target);
      }
    };
    const results = await Promise.allSettled(Array.from({ length: 4 }, copy));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }
  await copyTree(path.join(root, "src"), path.join(destination, "src"));
  fs.copyFileSync(path.join(root, "package.json"), path.join(destination, "package.json"));
  await copyTree(path.join(root, "node_modules"), path.join(destination, "node_modules"));
}
