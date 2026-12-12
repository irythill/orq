/** One front recorded in a conductor plan. */
export interface PlanFront { name: string; description: string; done: boolean }

/** One decision recorded in a conductor plan. */
export interface PlanDecision { text: string; pending: boolean }

/** Parsed view of the sections the board understands; other markdown is ignored. */
export interface Plan { title: string; fronts: PlanFront[]; decisions: PlanDecision[] }

/** Parse the optional, deliberately permissive plan.md convention used by the board. */
export function parsePlan(text: string): Plan {
  const lines = text.split(/\r?\n/);
  const title = /^#\s+Plan:\s*(.*?)\s*$/im.exec(text)?.[1] ?? "";
  const plan: Plan = { title, fronts: [], decisions: [] };
  let section = "";
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) { section = heading[1].trim().toLowerCase(); continue; }
    if (section === "fronts") {
      const item = /^\s*-\s*\[([ xX])\]\s*(.*?)\s*$/.exec(line);
      if (!item) continue;
      const [name, ...description] = item[2].split(/\s+—\s+/);
      plan.fronts.push({ name: name.trim(), description: description.join(" — ").trim(), done: item[1].toLowerCase() === "x" });
    } else if (section === "decisions") {
      const item = /^\s*-\s*\[([ xX])\]\s*(.*?)\s*$/.exec(line);
      if (!item) continue;
      const value = item[2].replace(/^(pending|decided):\s*/i, "").trim();
      const pending = /^pending:/i.test(item[2]) || (item[1] !== "x" && item[1] !== "X");
      plan.decisions.push({ text: value, pending });
    }
  }
  return plan;
}
