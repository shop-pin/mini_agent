// clean-dist.mjs——构建前清空 dist/（tsc outDir）。裸 tsc 只写不删：源码已删/改名的旧产物会
// 永久留在 dist（孤儿），污染"dist 是否由最新源码构建"的判断，也有被旧路径误 import 之虞。
// 只清 my_src/dist（tsc 产物）；src/host/webui/dist 是入库的 vite 产物，不在此列。
// 注意：挂机任务运行中勿执行（dist 会短暂为空约 10 秒，懒加载的动态 import 可能落空）。
import { rmSync } from "node:fs";
rmSync("dist", { recursive: true, force: true });
