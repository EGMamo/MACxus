import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * MaPC engine: reuses the Wine engine that MaPC (games.mapc.app) installs in
 * ~/Library/Application Support/MaPC. Its D3DMetal-capable engines are built from
 * CrossOver 26.3 sources and already carry D3DMetal as builtins (d3d12/dxgi/nvapi64 in
 * lib/wine/x86_64-windows, D3DMetal.framework in lib/external), so CrossOver is not needed.
 *
 * MACxus never writes inside MaPC's folder. It lays out a small adapter of symlinks under
 * its own data root so the Highball runner (engine/bin/wine, apple_gptk external + wine)
 * can drive the MaPC engine unchanged, on a prefix of its own (bottles-mapc/xbox-highball).
 */

export interface MaPCEngine {
  /** MaPC engine folder, e.g. .../MaPC/Engines/2.0.2 */
  engineDir: string;
  /** Folder holding bin/wine, lib/wine and the engine dylibs. */
  wineRoot: string;
  /** MaPC's imported Game Porting Toolkit D3DMetal (external/ + x86_64-windows/). */
  d3dmetalDir: string;
  version: string;
  wineVersion: string;
  d3dmetalVersion: string;
}

export const MAPC_MISSING = 'MaPC engine not found. Install MaPC, set up its extended engine with D3DMetal (MaPC → Settings → Engine), then refresh engine detection.';

const ENGINE_FILES = ['bin/wine', 'bin/wineserver', 'lib/wine/x86_64-windows/kernelbase.dll', 'lib/wine/x86_64-unix/ntdll.so'];
const D3DMETAL_FILES = ['external/D3DMetal.framework', 'external/libd3dshared.dylib', 'x86_64-windows/d3d12.dll', 'x86_64-windows/dxgi.dll'];
const SAFE_VERSION = /^[0-9][0-9A-Za-z._-]{0,31}$/;

export function mapcSupportDirectory(home = os.homedir()): string {
  return path.join(home, 'Library', 'Application Support', 'MaPC');
}

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map(part => Number.parseInt(part, 10) || 0);
  const pb = b.split(/[.-]/).map(part => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/**
 * Finds a MaPC engine that runs D3DMetal. MaPC's active engine is preferred when it
 * qualifies, otherwise the newest qualifying one. DXVK-only engines are ignored.
 */
export async function findMaPCEngine(supportDir = mapcSupportDirectory()): Promise<MaPCEngine | undefined> {
  const d3dmetalDir = path.join(supportDir, 'D3DMetal');
  if (!D3DMETAL_FILES.every(file => existsSync(path.join(d3dmetalDir, file)))) return undefined;
  const d3dmetalVersion = String((await readJson(path.join(d3dmetalDir, 'D3DMETAL.json')))?.version ?? '');
  const active = String((await readJson(path.join(supportDir, 'Settings.json')))?.activeEngineVersion ?? '');
  const versions = (await fs.readdir(path.join(supportDir, 'Engines')).catch(() => [] as string[])).filter(name => SAFE_VERSION.test(name));
  versions.sort((a, b) => (b === active ? 1 : 0) - (a === active ? 1 : 0) || compareVersions(b, a));
  for (const version of versions) {
    const engineDir = path.join(supportDir, 'Engines', version);
    const wineRoot = path.join(engineDir, 'wine');
    const manifest = await readJson(path.join(engineDir, 'ENGINE.json'));
    const backends = Array.isArray(manifest?.backends) ? manifest.backends.map(String) : [];
    if (!backends.some(name => name.toLowerCase() === 'd3dmetal')) continue;
    if (!ENGINE_FILES.every(file => existsSync(path.join(wineRoot, file)))) continue;
    if (!existsSync(path.join(wineRoot, 'lib/external/D3DMetal.framework'))) continue;
    return { engineDir, wineRoot, d3dmetalDir, version, wineVersion: String(manifest?.wineVersion ?? ''), d3dmetalVersion };
  }
  return undefined;
}

async function linkTo(link: string, target: string): Promise<void> {
  const current = await fs.readlink(link).catch(() => undefined);
  if (current === target) return;
  await fs.rm(link, { recursive: false, force: true }).catch(() => undefined);
  await fs.symlink(target, link);
}

export interface MaPCAdapter {
  /** Highball-style engine root: <root>/engine -> MaPC wine. */
  engineRoot: string;
  /** apple_gptk-style root: external/ and wine/ (wine/x86_64-windows/d3d12.dll). */
  appleGptkRoot: string;
  /** Engine dylib folder (GnuTLS, MoltenVK, FreeType…), used for dyld fallback. */
  lib: string;
  bottlesRoot: string;
}

/** Writes the symlink adapter under MACxus's own data root. Nothing in MaPC's folder is touched. */
export async function prepareMaPCAdapter(engine: MaPCEngine, dataRoot: string): Promise<MaPCAdapter> {
  const root = mapcAdapterRoot(dataRoot, engine.version);
  const gptk = path.join(root, 'apple_gptk');
  await fs.mkdir(gptk, { recursive: true });
  await linkTo(path.join(root, 'engine'), engine.wineRoot);
  await linkTo(path.join(gptk, 'external'), path.join(engine.d3dmetalDir, 'external'));
  await linkTo(path.join(gptk, 'wine'), engine.d3dmetalDir);
  return { engineRoot: root, appleGptkRoot: gptk, lib: path.join(engine.wineRoot, 'lib'), bottlesRoot: path.join(dataRoot, 'bottles-mapc') };
}

/** Defaults for this engine; profile and launch options still win (the wrapper uses ${KEY:-value}). */
export const MAPC_DEFAULT_ENV: Record<string, string> = { CX_ACTIVE_GRAPHICS_BACKEND: 'd3dmetal' };

/** Where MaPC's "Get GStreamer" flow has the official GStreamer runtime installer put it. */
export const SYSTEM_FRAMEWORKS = '/Library/Frameworks';
const GSTREAMER_LIB = 'GStreamer.framework/Versions/1.0/lib';
const GSTREAMER_MARKER = `${GSTREAMER_LIB}/libgstreamer-1.0.0.dylib`;
const GSTREAMER_LIBAV = `${GSTREAMER_LIB}/gstreamer-1.0/libgstlibav.dylib`;
export const OFFICIAL_GSTREAMER_URL = 'https://gstreamer.freedesktop.org/download/#macos';

export type MaPCVideoSource = 'system' | 'macxus' | 'missing';
export interface MaPCVideoStatus { source: MaPCVideoSource; libav: boolean }

/** The adapter's own copy of the pinned video libraries lives in <adapter>/macxus-video/frameworks. */
export function mapcAdapterRoot(dataRoot: string, version: string): string {
  return path.join(dataRoot, 'engines', 'mapc', version);
}
function macxusVideoRoot(adapterRoot: string): string { return path.join(adapterRoot, 'macxus-video'); }

/**
 * Video libraries for the MaPC engine. The official GStreamer runtime (what MaPC itself uses, from
 * /Library/Frameworks) wins; otherwise MACxus' own pinned copy, if the user downloaded it.
 */
export function mapcVideoStatus(dataRoot: string, version: string, systemRoot = SYSTEM_FRAMEWORKS): MaPCVideoStatus {
  if (existsSync(path.join(systemRoot, GSTREAMER_MARKER))) return { source: 'system', libav: existsSync(path.join(systemRoot, GSTREAMER_LIBAV)) };
  const own = path.join(macxusVideoRoot(mapcAdapterRoot(dataRoot, version)), 'frameworks');
  if (existsSync(path.join(own, GSTREAMER_MARKER))) return { source: 'macxus', libav: existsSync(path.join(own, GSTREAMER_LIBAV)) };
  return { source: 'missing', libav: false };
}

/**
 * Points <adapter>/frameworks (read by the Highball wrapper) at the chosen video libraries. Never
 * downloads: a missing GStreamer is reported so the user can install it with MaPC or in MACxus.
 * A real frameworks folder from an earlier MACxus build is moved to macxus-video/frameworks.
 */
export async function linkMaPCVideo(dataRoot: string, version: string, systemRoot = SYSTEM_FRAMEWORKS): Promise<MaPCVideoStatus> {
  const adapter = mapcAdapterRoot(dataRoot, version);
  const link = path.join(adapter, 'frameworks');
  const own = macxusVideoRoot(adapter);
  await fs.mkdir(adapter, { recursive: true });
  const stat = await fs.lstat(link).catch(() => undefined);
  if (stat?.isDirectory() && existsSync(path.join(link, GSTREAMER_MARKER)) && !existsSync(path.join(own, 'frameworks'))) {
    await fs.mkdir(own, { recursive: true });
    await fs.rename(link, path.join(own, 'frameworks'));
  }
  const status = mapcVideoStatus(dataRoot, version, systemRoot);
  const target = status.source === 'system' ? systemRoot : status.source === 'macxus' ? path.join(own, 'frameworks') : undefined;
  const current = await fs.lstat(link).catch(() => undefined);
  if (current && !current.isSymbolicLink()) {
    if (target) await fs.rm(link, { recursive: true, force: true });
    else return status;
  }
  if (target) await linkTo(link, target);
  else if (current?.isSymbolicLink()) await fs.rm(link, { force: true });
  return status;
}

/** Folder that receives MACxus' own pinned download (installed as <folder>/frameworks). */
export function mapcVideoDownloadRoot(dataRoot: string, version: string): string {
  return macxusVideoRoot(mapcAdapterRoot(dataRoot, version));
}
