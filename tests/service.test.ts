import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { root } from "../scripts/build"

setDefaultTimeout(30_000)

const shell =
  process.env.TEST_SHELL ??
  (process.platform === "win32"
    ? "C:/Program Files/Git/bin/bash.exe"
    : "/bin/sh")
const posix = (path: string) =>
  path
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, (_, drive: string) => "/" + drive.toLowerCase())
let temp: string
let sequence = 0

beforeAll(async () => {
  await mkdir(join(root, ".cache"), { recursive: true })
  temp = await mkdtemp(join(root, ".cache", "service-test-"))
})
afterAll(async () => {
  if (temp && resolve(temp).startsWith(resolve(root, ".cache") + sep))
    await rm(temp, { recursive: true, force: true })
})

async function fixture(
  options: {
    visible?: string
    mode?: string
    marker?: string
    prepared?: boolean
    mounted?: boolean
    initMounted?: boolean
    booted?: boolean
    busy?: boolean
    delay?: boolean
    disableOnWait?: boolean
  } = {},
) {
  const directory = join(temp, String(sequence++))
  const mod = join(directory, "module")
  const nomount = join(directory, "nomount")
  const backing = join(mod, "apex/com.android.conscrypt/cacerts/0f4ed297.0")
  const target = join(directory, "visible.0")
  await Promise.all([
    mkdir(join(mod, "logs"), { recursive: true }),
    mkdir(join(mod, "apex/com.android.conscrypt/cacerts"), { recursive: true }),
    mkdir(join(nomount, "bin"), { recursive: true }),
  ])
  await Bun.write(backing, "prepared CA")
  if (options.visible !== undefined) await Bun.write(target, options.visible)
  await Bun.write(
    join(mod, "logs/boot.log"),
    options.prepared === false ? "ERROR: failed\n" : "PREPARED: certificate\n",
  )
  await Bun.write(join(nomount, "module.prop"), "id=nomount\nmetamodule=true\n")
  if (options.marker) await Bun.write(join(directory, options.marker), "")
  const apex =
    "170 59 254:71 / /apex/com.android.conscrypt ro - ext4 /dev/block/dm-71 ro"
  await Bun.write(
    join(directory, "mountinfo"),
    options.mounted === false || options.delay ? "" : apex + "\n",
  )
  await Bun.write(
    join(directory, "init-mountinfo"),
    options.initMounted ? apex + "\n" : "",
  )
  await Bun.write(join(directory, "busybox"), "#!/bin/sh\nexit 0\n")
  await Bun.write(
    join(nomount, "bin/nm"),
    `#!/bin/sh
case "$1 $2" in
  'version ') [ '${options.mode ?? ""}' != api-fail ] ;;
  'rule list') echo 'fixture rules' ;;
  'rule del') echo "del $3" >> '${posix(directory)}/calls'; rm -f '${posix(target)}' ;;
  'rule add')
    echo "add $3 $4" >> '${posix(directory)}/calls'
    [ '${options.mode ?? ""}' != add-fail ] || exit 1
    [ '${options.mode ?? ""}' != invisible ] || exit 0
    cp "$4" "$3" ;;
  *) exit 1 ;;
esac
`,
  )
  let script = await Bun.file(join(root, "module/service.sh")).text()
  script = script
    .replace("NOMOUNT=/data/adb/modules/nomount", `NOMOUNT='${posix(nomount)}'`)
    .replace(
      "TARGET=/apex/com.android.conscrypt/cacerts/0f4ed297.0",
      `TARGET='${posix(target)}'`,
    )
    .replaceAll("/data/adb/nomount/", posix(directory) + "/")
    .replaceAll("/data/adb/ksu/bin/busybox", posix(join(directory, "busybox")))
    .replaceAll("/proc/self/mountinfo", '"$SELF_MOUNTINFO"')
    .replaceAll(
      "/proc/1/mountinfo",
      `'${posix(join(directory, "init-mountinfo"))}'`,
    )
  const stubs = `
SELF_MOUNTINFO='${posix(join(directory, "mountinfo"))}'
if [ "$FIXTURE_GLOBAL" = 1 ]; then
  SELF_MOUNTINFO='${posix(join(directory, "init-mountinfo"))}'
fi
getprop() { echo '${options.booted === false ? "0" : "1"}'; }
su() {
  [ "$1 $2 $3" = '-M -p -c' ] || return 1
  FIXTURE_GLOBAL=1 sh "$ADGUARD_CA_SERVICE" --verify-global
}
# Model Android's lock availability; Git Bash does not provide flock.
flock() { return ${options.busy ? "1" : "0"}; }
sleep() {
  echo waited >> '${posix(directory)}/waits'
  ${options.delay ? `echo '${apex}' > '${posix(directory)}/mountinfo'` : ":"}
  ${options.disableOnWait ? `touch '${posix(mod)}/disable'` : ":"}
}
`
  await Bun.write(join(mod, "service.sh"), stubs + script)
  const result = Bun.spawnSync(
    [
      shell,
      "-c",
      `chmod +x nomount/bin/nm busybox; sh '${posix(join(mod, "service.sh"))}'`,
    ],
    {
      cwd: directory,
      env: { ...process.env, MSYS_NO_PATHCONV: "1" },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  expect(result.exitCode).toBe(0)
  const log = await Bun.file(join(mod, "logs/service.log")).text()
  const calls = (await Bun.file(join(directory, "calls")).exists())
    ? await Bun.file(join(directory, "calls")).text()
    : ""
  const waits = (await Bun.file(join(directory, "waits")).exists())
    ? (await Bun.file(join(directory, "waits")).text()).trim().split("\n")
        .length
    : 0
  expect(await readFile(backing, "utf8")).toBe("prepared CA")
  return { log, calls, waits, target, backing }
}

test("healthy injection is verified without changing rules", async () => {
  const f = await fixture({ visible: "prepared CA" })
  expect(f.log).toContain("VERIFIED:")
  expect(f.calls).toBe("")
})
for (const visible of [undefined, "wrong CA"]) {
  test(`repair ${visible === undefined ? "missing" : "mismatched"} system path`, async () => {
    const f = await fixture({ visible })
    expect(f.log).toContain("after repair")
    expect(f.calls.trim().split("\n")).toEqual([
      `del ${posix(f.target)}`,
      `add ${posix(f.target)} ${posix(f.backing)}`,
    ])
    expect(await readFile(f.target, "utf8")).toBe("prepared CA")
  })
}
test("waits for actual APEX mount then repairs", async () => {
  const f = await fixture({ delay: true })
  expect(f.waits).toBe(1)
  expect(f.log).toContain("after repair")
})
test("repairs through KernelSU global namespace when only init sees the APEX", async () => {
  const f = await fixture({ mounted: false, initMounted: true })
  expect(f.log).toContain("RETRY: using the KernelSU global namespace")
  expect(f.log).toContain(
    "VERIFIED: system path matches prepared certificate after repair",
  )
  expect(f.waits).toBe(0)
  expect(f.calls.trim().split("\n")).toHaveLength(2)
  expect(await readFile(f.target, "utf8")).toBe("prepared CA")
})
for (const mode of ["add-fail", "invisible"]) {
  test(`${mode} stops after three repairs, without false success`, async () => {
    const f = await fixture({ mode })
    expect(f.calls.match(/^add /gm)?.length).toBe(3)
    expect(f.log).toContain("ERROR:")
    expect(f.log).not.toContain("VERIFIED:")
  })
}
for (const options of [
  { mounted: false },
  { booted: false },
  { busy: true },
  { mode: "api-fail" },
]) {
  test(`readiness timeout does not mutate rules: ${JSON.stringify(options)}`, async () => {
    const f = await fixture(options)
    expect(f.waits).toBe(23)
    expect(f.calls).toBe("")
    expect(f.log).toContain("ERROR:")
  })
}
for (const marker of [
  "module/disable",
  "module/remove",
  "module/skip_mount",
  "nomount/disable",
  "nomount/remove",
  "nomount/skip_mount",
  "disable",
]) {
  test(`respects ${marker}`, async () => {
    const f = await fixture({ marker })
    expect(f.calls).toBe("")
    expect(f.log).toContain("SKIPPED:")
  })
}
test("does not reinject a certificate after failed preparation", async () => {
  const f = await fixture({ prepared: false })
  expect(f.calls).toBe("")
  expect(f.log).toContain("SKIPPED:")
})
test("rechecks disable flags while waiting", async () => {
  const f = await fixture({ delay: true, disableOnWait: true })
  expect(f.waits).toBe(1)
  expect(f.calls).toBe("")
  expect(f.log).toContain("SKIPPED:")
})
