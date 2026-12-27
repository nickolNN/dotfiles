// Model.js unit checks. Plain node, no Qt:
//   node test.js
// The /proc fixtures are real captures of this machine's files.
"use strict";

const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.join(__dirname, "Model.js"), "utf8")
  .replace(/^(var|function) /gm, (m) => m) // keep as-is, evaluated below
const Model = {};
eval(src + "\nObject.assign(Model, {" + [
  "statSums", "parseStat", "usagePercent", "coreUsages", "parseLoadavg",
  "parseCpuinfo", "summarize", "tempProbeScript", "parseTempProbe", "milliToC",
  "toUnit", "fromUnit", "pushHistory", "tier", "barText", "tooltip",
  "shortModel", "mhzToGhz", "trim", "clampInt", "asBool", "normalizeUnit",
  "powerProbeScript", "parsePowerProbe", "pushEnergy", "wattsFromEnergy",
  "milliToW", "watts", "wattsShort", "toNum", "milliToW"
].map((n) => n + ": " + n).join(", ") + "});");

let pass = 0, fail = 0;
function eq(name, got, want) {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a === b) { pass++; return; }
  fail++;
  console.log("FAIL " + name + "\n  got  " + a + "\n  want " + b);
}
function near(name, got, want, tol) {
  if (Math.abs(got - want) <= tol) { pass++; return; }
  fail++;
  console.log("FAIL " + name + "  got " + got + " want ~" + want);
}

// ---- /proc/stat ---------------------------------------------------------

const statA = "cpu  1000 20 300 8000 100 5 10 0 0 0\ncpu0 500 10 150 4000 50 2 5 0 0 0\ncpu1 500 10 150 4000 50 3 5 0 0 0\nintr 123\n";
const statB = "cpu  1100 20 350 8400 100 5 15 0 0 0\ncpu0 550 10 175 4200 50 2 7 0 0 0\ncpu1 550 10 175 4200 50 3 8 0 0 0\nintr 124\n";
const a = Model.parseStat(statA), b = Model.parseStat(statB);

eq("stat: core count", a.cores.length, 2);
eq("stat: ignores intr line", a.all.busy + a.all.total, 1000 + 20 + 300 + 5 + 10 + (1000 + 20 + 300 + 8000 + 100 + 5 + 10));
eq("stat: cores sorted", a.cores.map((c) => c.index), [0, 1]);
near("stat: usage over the interval", Model.usagePercent(a.all, b.all), 100 * 155 / 555, 0.001);
eq("stat: no previous sample", Model.usagePercent(null, b.all), null);
eq("stat: counters did not move", Model.usagePercent(a.all, a.all), null);
eq("stat: short line", Model.statSums(["1", "2", "3"]), null);
eq("stat: junk", Model.parseStat("nothing to see").all, null);
eq("stat: negative", Model.statSums(["1", "-2", "3", "4"]), null);

const perCore = Model.coreUsages(a.cores, b.cores);
eq("stat: per core length", perCore.length, 2);
eq("stat: per core values in range", perCore.every((v) => v >= 0 && v <= 100), true);
eq("stat: mismatched snapshots", Model.coreUsages([{ index: 0, busy: 1, total: 2 }], b.cores).length, 2);

// ---- /proc/loadavg ------------------------------------------------------

const load = Model.parseLoadavg("0.25 0.38 0.33 2/727 36265\n");
eq("loadavg: 1m", load.l1, 0.25);
eq("loadavg: 5m", load.l5, 0.38);
eq("loadavg: 15m", load.l15, 0.33);
eq("loadavg: runnable", load.runnable, 2);
eq("loadavg: tasks", load.tasks, 727);
eq("loadavg: empty", Model.parseLoadavg(""), { l1: null, l5: null, l15: null, runnable: null, tasks: null });
eq("loadavg: junk", Model.parseLoadavg("<img src=x> more"), { l1: null, l5: null, l15: null, runnable: null, tasks: null });

// ---- /proc/cpuinfo ------------------------------------------------------

const cpuinfo = [
  "processor\t: 0", "model name\t: Intel(R) Core(TM) i5-9600K CPU @ 3.70GHz",
  "cpu MHz\t\t: 4800.111", "", "processor\t: 1",
  "model name\t: Intel(R) Core(TM) i5-9600K CPU @ 3.70GHz",
  "cpu MHz\t\t: 1200.000", "",
  // a board with no MHz at all must not produce a zero
  "processor\t: 2", "BogoMIPS\t: 4000.00", ""
].join("\n");
const info = Model.parseCpuinfo(cpuinfo);
eq("cpuinfo: model", info.model, "Intel(R) Core(TM) i5-9600K CPU @ 3.70GHz");
eq("cpuinfo: cores", info.cores, [4800.111, 1200.0]);
eq("cpuinfo: empty", Model.parseCpuinfo("").cores, []);
const sum = Model.summarize(info.cores);
near("cpuinfo: average", sum.avg, 3000.0555, 0.001);
eq("cpuinfo: min", sum.min, 1200);
eq("cpuinfo: max", sum.max, 4800.111);
eq("cpuinfo: count", sum.count, 2);
eq("summarize: nothing", Model.summarize([null, null]), { avg: null, min: null, max: null, count: 0 });
eq("summarize: null list", Model.summarize(null), { avg: null, min: null, max: null, count: 0 });
eq("model: shortened", Model.shortModel("Intel(R) Core(TM) i5-9600K CPU @ 3.70GHz"),
  "Intel Core i5-9600K CPU @ 3.70GHz");

// ---- temperature --------------------------------------------------------

eq("probe: empty output", Model.parseTempProbe(""), { path: "", maxC: null, critC: null });
eq("probe: not a sysfs path", Model.parseTempProbe("/etc/passwd\t50000\t80000").path, "");
eq("probe: relative path", Model.parseTempProbe("hwmon6/temp1_input").path, "");
const probe = Model.parseTempProbe("/sys/class/hwmon/hwmon6/temp1_input\t90000\t100000\n");
eq("probe: path", probe.path, "/sys/class/hwmon/hwmon6/temp1_input");
eq("probe: max", probe.maxC, 90);
eq("probe: crit", probe.critC, 100);
eq("probe: missing limits", Model.parseTempProbe("/sys/a\t\t").maxC, null);
eq("milli: junk", Model.milliToC("abc"), null);
eq("milli: absurd", Model.milliToC("99999999"), null);
eq("milli: value", Model.milliToC("36000"), 36);
eq("unit: to F", Model.toUnit(100, "F"), 212);
eq("unit: to C", Model.toUnit(100, "C"), 100);
eq("unit: null", Model.toUnit(null, "F"), null);
near("unit: from F", Model.fromUnit(212, "F"), 100, 0.0001);
eq("probe script: fixed", /`|\$\(.*user/.test(Model.tempProbeScript()), false);

// ---- history, tiers, text ----------------------------------------------

eq("history: caps", Model.pushHistory(new Array(10).fill(1), 5, 3).length, 3);
eq("history: null sample counts as idle", Model.pushHistory([], null, 5), [0]);
eq("history: clamped", Model.pushHistory([], 140, 5), [100]);
eq("tier: calm", Model.tier(10, 60, 90), 0);
eq("tier: warn", Model.tier(61, 60, 90), 1);
eq("tier: alert", Model.tier(95, 60, 90), 2);
eq("tier: band off", Model.tier(95, 60, 0), 1);
eq("tier: no value", Model.tier(null, 60, 90), 0);
eq("barText: drops empties", Model.barText(["37%", "", "54°"]), "37% 54°");
eq("tooltip: drops empty rows", Model.tooltip("CPU", [["Load", "37%"], ["Temp", ""]]),
  "CPU" + "\u00a0".repeat(7) + "\n" + "Load   37%");
eq("tooltip: title only", Model.tooltip("CPU", []), "CPU");
eq("settings: clamp", Model.clampInt("700", 250, 60000, 500), 700);
eq("settings: bad value", Model.clampInt("nope", 250, 60000, 500), 500);
eq("settings: bool", Model.asBool(true, false), true);
eq("settings: non-bool", Model.asBool("yes", true), true);
eq("settings: unit", Model.normalizeUnit("f"), "C");
eq("settings: unit F", Model.normalizeUnit("F"), "F");

// The tooltip is bar chrome: markup-shaped text must stay one plain string and
// must not grow a line per newline it carries.
const hostile = Model.tooltip("CPU", [["Gov", "<img src=https://example.invalid/x>"]]);
eq("tooltip: single line", hostile.split("\n").length, 2);
eq("tooltip: markup survives as text", hostile.indexOf("<img") > 0, true);
eq("tooltip: pad is nbsp", /\u00a0/.test(hostile), true);

// ---- power ----

// The probe script is a fixed string run through sh; it must not interpolate
// anything, and must name both power shapes.
const ps = Model.powerProbeScript();
eq("probe: no interpolation", /\$\{?(usage|temp|settings|path)\b/.test(ps), false);
eq("probe: hwmon path", ps.indexOf("power1_input") > 0, true);
eq("probe: rapl path", ps.indexOf("/sys/class/powercap/") > 0 || ps.indexOf("/sys/class/powercap/*/") > 0, true);
eq("probe: checks readable", ps.indexOf("-r") > 0, true);

eq("power: energy counter", Model.parsePowerProbe("power\t/sys/class/powercap/intel-rapl:0/energy_uj\tuj\t262143328850\nlimit\t95000000"),
  { path: "/sys/class/powercap/intel-rapl:0/energy_uj", unit: "uj", maxUj: 262143328850, limitW: 95, lockedPath: "" });
eq("power: milliwatt sensor", Model.parsePowerProbe("power\t/sys/class/hwmon/hwmon3/power1_input\tmw\t0"),
  { path: "/sys/class/hwmon/hwmon3/power1_input", unit: "mw", maxUj: null, limitW: null, lockedPath: "" });
eq("power: nothing found", Model.parsePowerProbe(""), { path: "", unit: "", maxUj: null, limitW: null, lockedPath: "" });
eq("power: locked counter", Model.parsePowerProbe("locked\t/sys/class/powercap/intel-rapl:0/energy_uj").lockedPath,
  "/sys/class/powercap/intel-rapl:0/energy_uj");
// 4095 W is the largest number the field can hold, i.e. no ceiling stated.
eq("power: absurd limit", Model.parsePowerProbe("limit\t4095875000").limitW, null);
eq("power: tiny limit", Model.parsePowerProbe("limit\t500000").limitW, null);
eq("power: path outside sys", Model.parsePowerProbe("power\t/etc/passwd\tuj\t0").path, "");
eq("power: unknown unit", Model.parsePowerProbe("power\t/sys/x\tgps\t0").path, "");

// 50 J over 500 ms is 100 W.
let en = Model.pushEnergy([], 1000, 0, 2000);
en = Model.pushEnergy(en, 1500, 50000000, 2000);
near("power: slope", Model.wattsFromEnergy(en, 262143328850), 100, 0.001);
// The counter wrapped past its range: 3 J in a second.
near("power: wrap", Model.wattsFromEnergy([[0, 262143328850 - 1000000], [1000, 2000000]], 262143328850), 3, 0.001);
eq("power: wrap without range", Model.wattsFromEnergy([[0, 99], [1000, 1]], null), null);
eq("power: one sample", Model.wattsFromEnergy([[0, 5]], 100), null);
eq("power: clock too close", Model.wattsFromEnergy([[0, 0], [10, 1000]], 1e9), null);
eq("power: clock backwards drops", Model.pushEnergy([[1000, 5]], 900, 7, 2000), [[1000, 5]]);
eq("power: window trims", Model.pushEnergy([[0, 0], [1000, 1]], 4000, 2, 2000), [[4000, 2]]);
eq("power: unreadable tick", Model.pushEnergy([[1000, 5]], 1500, "", 2000), [[1000, 5]]);

eq("power: mW", Model.milliToW("42500"), 42.5);
eq("power: mW empty", Model.milliToW(""), null);
eq("power: mW negative", Model.milliToW("-5"), null);
eq("power: watts", Model.watts(12.4), "12 W");
eq("power: watts short", Model.wattsShort(12.6), "13W");
eq("power: watts none", Model.watts(null), "");
eq("power: toNum empty", Model.toNum(""), null);

console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
