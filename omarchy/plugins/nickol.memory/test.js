// Model.js unit checks. Plain node, no Qt:
//   node test.js
// The /proc fixtures are real captures of this machine's files, plus the
// shapes a different machine or a hostile file could take.
"use strict";

const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.join(__dirname, "Model.js"), "utf8");
const Model = {};
eval(src + "\nObject.assign(Model, {" + [
  "parseMeminfo", "memSummary", "percentOf", "parseSwaps", "parseVmstat",
  "swapRates", "parsePressure", "parseZramStat", "compressionRatio",
  "kbToGb", "kbTextValue", "normalizeMode", "shortDevice", "pushHistory",
  "tier", "barText", "tooltip", "trim", "clampInt", "asBool", "isNum", "pair",
  "trimZeroFraction"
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

// ---- /proc/meminfo ------------------------------------------------------

const meminfo = [
  "MemTotal:       32791172 kB",
  "MemFree:        10767884 kB",
  "MemAvailable:   27318204 kB",
  "Buffers:           91172 kB",
  "Cached:         17935704 kB",
  "SwapCached:            0 kB",
  "SwapTotal:      41185464 kB",
  "SwapFree:       41185464 kB",
  "Dirty:               420 kB",
  "Shmem:            143160 kB",
  "SReclaimable:     165608 kB",
  "KernelStack:       12856 kB",
  "PageTables:        36656 kB",
  "CommitLimit:    57581048 kB",
  "Committed_AS:    7567680 kB",
  "HugePages_Total:       0",
  "GarbageField:     999999 kB"
].join("\n");
const info = Model.parseMeminfo(meminfo);
eq("meminfo: total", info.memTotal, 32791172);
eq("meminfo: Committed_AS underscore key", info.committedAs, 7567680);
eq("meminfo: CommitLimit", info.commitLimit, 57581048);
eq("meminfo: Active(file) parenthesised key",
  Model.parseMeminfo("Active(file):   100 kB").activeFile, 100);
eq("meminfo: file-backed is the two LRU lists",
  Model.memSummary(Model.parseMeminfo("MemTotal: 1000 kB\nActive(file): 100 kB\nInactive(file): 25 kB\n")).fileKb, 125);
eq("meminfo: unknown field dropped", info.garbageField, undefined);
eq("meminfo: unitless field dropped", info.hugePagesTotal, undefined);
eq("meminfo: empty", Model.parseMeminfo(""), {});
eq("meminfo: junk", Model.parseMeminfo("<img src=x>: 1 kB"), {});

const sum = Model.memSummary(info);
eq("meminfo: used is total minus available", sum.usedKb, 32791172 - 27318204);
eq("meminfo: cache counts buffers, cache and slab",
  sum.reclaimKb, 91172 + 17935704 + 165608);
eq("meminfo: dirty", sum.dirtyKb, 420);
eq("meminfo: swap", sum.swapTotalKb, 41185464);
near("meminfo: percent", Model.percentOf(sum.usedKb, sum.totalKb),
  100 * 5472968 / 32791172, 0.001);

// A kernel too old for MemAvailable falls back to the arithmetic `free` does.
const old = Model.memSummary({
  memTotal: 1000000, memFree: 200000, buffers: 100000, cached: 400000,
  sReclaimable: 50000
});
eq("meminfo: fallback used", old.usedKb, 250000);
eq("meminfo: no MemAvailable means null", old.availKb, null);
eq("meminfo: no total is no reading", Model.memSummary({ memFree: 1 }), null);
eq("meminfo: empty file is no reading", Model.memSummary({}), null);
eq("percent: zero total", Model.percentOf(1, 0), null);
eq("percent: no value", Model.percentOf(null, 10), null);

// ---- /proc/swaps --------------------------------------------------------

const swaps = [
  "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority",
  "/swap/swapfile                          file\t32796860\t0\t\t0",
  "/dev/zram0                              partition\t8388604\t1048576\t\t100"
].join("\n");
const s = Model.parseSwaps(swaps);
eq("swaps: devices", s.devices.length, 2);
eq("swaps: zram priority", s.devices[1].priority, 100);
eq("swaps: zram used", s.devices[1].usedKb, 1048576);
eq("swaps: type", s.devices[1].type, "partition");
eq("swaps: totals", [s.totalKb, s.usedKb], [32796860 + 8388604, 1048576]);
eq("swaps: header only", Model.parseSwaps(swaps.split("\n")[0]),
  { devices: [], totalKb: 0, usedKb: 0 });
eq("swaps: empty", Model.parseSwaps(""), { devices: [], totalKb: 0, usedKb: 0 });
// A name that is not a path is not a swap device, whatever the file says.
eq("swaps: rejects junk names",
  Model.parseSwaps("http://example.invalid\tfile\t1\t1\t0").devices.length, 0);
eq("swaps: used clamped to size",
  Model.parseSwaps("/a\tfile\t100\t999999\t0").devices[0].usedKb, 100);
eq("swaps: device cap", Model.parseSwaps(
  Array.from({ length: 40 }, (_, i) => "/dev/s" + i + "\tfile\t10\t1\t0").join("\n")
).devices.length, 16);

// ---- /proc/vmstat -------------------------------------------------------

const vm = ["pswpin 0", "pswpout 0", "oom_kill 0", "allocstall_normal 3",
  "allocstall_movable 4", "pgscan_kswapd 12", "garbage x"].join("\n");
const vm1 = Model.parseVmstat(vm);
eq("vmstat: pswpin", vm1.pswpin, 0);
eq("vmstat: oom_kill", vm1.oomKill, 0);
eq("vmstat: empty", Model.parseVmstat("").pswpout, null);
eq("vmstat: alloc stalls summed", vm1.allocstall, 7);
eq("vmstat: pair ignores junk", (() => { let n = 0; Model.pair("a", () => n++); return n; })(), 0);

const vm2 = { pswpin: 1000, pswpout: 2000, oomKill: 0, allocstall: 7 };
const vm3 = { pswpin: 1500, pswpout: 2500, oomKill: 1, allocstall: 7 };
const rates = Model.swapRates(vm2, vm3, 5000, 4);
eq("rates: in", rates.inKb, 500 * 4 / 5);
eq("rates: out", rates.outKb, 500 * 4 / 5);
eq("rates: totals since boot", [rates.totalInKb, rates.totalOutKb], [6000, 10000]);
eq("rates: first sample", Model.swapRates(null, vm3, 5000, 4), null);
eq("rates: counters went backwards", Model.swapRates(vm3, vm2, 5000, 4), null);
eq("rates: no elapsed time", Model.swapRates(vm2, vm3, 0, 4), null);
eq("rates: page size 16k", Model.swapRates(vm2, vm3, 1000, 16).inKb, 500 * 16);

// ---- /proc/pressure -----------------------------------------------------

const psi = "some avg10=0.00 avg60=1.50 avg300=2.25 total=4375\nfull avg10=0.00 avg60=0.50 avg300=0.75 total=1843\n";
const p = Model.parsePressure(psi);
eq("psi: some avg60", p.some.avg60, 1.5);
eq("psi: full avg300", p.full.avg300, 0.75);
eq("psi: total", p.some.total, 4375);
eq("psi: absent file", Model.parsePressure(""), { some: null, full: null });
eq("psi: junk", Model.parsePressure("<img src=x>"), { some: null, full: null });
eq("psi: half a line", Model.parsePressure("some avg10=1.00").some.avg60, null);
eq("psi: half a line keeps what it read", Model.parsePressure("some avg10=1.00").some.avg10, 1);

// ---- zram ---------------------------------------------------------------

const z = Model.parseZramStat("10485760\t1048576\t0\t2097152\t3145728\t0\t0\t0\n");
eq("zram: original", z.origKb, 10240);
eq("zram: memory used", z.usedKb, 2048);
eq("zram: max", z.maxKb, 3072);
eq("zram: short line", Model.parseZramStat("1\t2\t3"), null);
eq("zram: empty", Model.parseZramStat(""), null);
near("zram: ratio", Model.compressionRatio(10485760 / 1024, 2048), 5, 0.001);
eq("zram: nothing compressed yet", Model.compressionRatio(0, 0), null);

// ---- sizes --------------------------------------------------------------

eq("kb to gb", Model.kbToGb(1024 * 1024), 1);
eq("kb to gb: none", Model.kbToGb(null), null);
eq("size: kilobytes", Model.kbTextValue(420), { value: 420, unit: "KB", decimals: 0 });
near("size: megabytes", Model.kbTextValue(12856).value, 12.55, 0.01);
eq("size: megabytes unit", Model.kbTextValue(12856).unit, "MB");
near("size: gigabytes", Model.kbTextValue(32791172).value, 31.272, 0.01);
eq("size: gigabytes decimals", Model.kbTextValue(32791172).decimals, 1);
eq("size: negative", Model.kbTextValue(-1), null);
eq("size: zero is zero", Model.kbTextValue(0), { value: 0, unit: "KB", decimals: 0 });

// ---- settings, history, text -------------------------------------------

eq("fraction: keeps a real one", Model.trimZeroFraction("5,7", ","), "5,7");
eq("fraction: drops a zero", Model.trimZeroFraction("0,0", ","), "0");
eq("fraction: drops a zero, dot", Model.trimZeroFraction("31.0", "."), "31");
eq("fraction: nothing to drop", Model.trimZeroFraction("10", "."), "10");
eq("fraction: a bare zero stays", Model.trimZeroFraction("0", "."), "0");
eq("fraction: default separator", Model.trimZeroFraction("1.0", null), "1");

eq("mode: default", Model.normalizeMode(""), "usedTotal");
eq("mode: usedTotal spelling", Model.normalizeMode("used_total"), "usedTotal");
eq("mode: used", Model.normalizeMode("Used"), "used");
eq("mode: percent", Model.normalizeMode("percent"), "percent");
eq("mode: junk", Model.normalizeMode("<script>"), "usedTotal");
eq("history: caps", Model.pushHistory(new Array(10).fill(1), 5, 3).length, 3);
eq("history: null sample counts as empty", Model.pushHistory([], null, 5), [0]);
eq("history: clamped", Model.pushHistory([], 140, 5), [100]);
eq("tier: calm", Model.tier(10, 75, 90), 0);
eq("tier: warn", Model.tier(80, 75, 90), 1);
eq("tier: alert", Model.tier(95, 75, 90), 2);
eq("tier: band off", Model.tier(95, 75, 0), 1);
eq("tier: no value", Model.tier(null, 75, 90), 0);
eq("barText: drops empties", Model.barText(["5.4GB", "", "0.0GB"]), "5.4GB 0.0GB");
eq("device name: /dev stripped", Model.shortDevice("/dev/zram0"), "zram0");
eq("device name: swap dir", Model.shortDevice("/swap/swapfile"), "/swapfile");
eq("device name: length capped", Model.shortDevice("/" + "x".repeat(300)).length, 64);
eq("tooltip: drops empty rows", Model.tooltip("Memory", [["Used", "5 GB"], ["Swap", ""]]),
  "Memory" + "\u00a0".repeat(5) + "\n" + "Used   5 GB");
eq("tooltip: title only", Model.tooltip("Memory", []), "Memory");
eq("settings: clamp", Model.clampInt("1500", 500, 60000, 5000), 1500);
eq("settings: bad value", Model.clampInt("nope", 500, 60000, 5000), 5000);
eq("settings: bool", Model.asBool(false, true), false);
eq("settings: non-bool", Model.asBool("yes", true), true);

// Device names come from /proc, and the tooltip is bar chrome: markup-shaped
// text must stay one plain string and must not grow a line per newline it
// carries.
const hostileName = Model.shortDevice("/dev/<img src=https://example.invalid/x>");
const hostile = Model.tooltip("Memory", [["Device", hostileName]]);
eq("tooltip: single line", hostile.split("\n").length, 2);
eq("tooltip: markup survives as text", hostile.indexOf("<img") > 0, true);
eq("tooltip: pad is nbsp", /\u00a0/.test(hostile), true);
// The file is read line by line, so a name carrying a newline cannot split a
// row: the fragment that does not start with / is not a device at all.
eq("swaps: newline in a name cannot split a row",
  Model.parseSwaps("/dev/a\nb\tfile\t10\t1\t0").devices.length, 0);

console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
