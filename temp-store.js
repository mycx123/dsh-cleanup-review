import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const DAY = 86_400_000;
const TEMP_DIR = '.dsh-tmp';
const MANIFEST = 'temp-store.json';
const MAX_MANIFEST = 8 * 1024 * 1024;
const WINDOWS = process.platform === 'win32';
const ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const ENTRY_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:\.|$)/i;
const STAT_FIELDS = ['dev', 'ino', 'mode', 'size', 'birthtimeNs', 'ctimeNs', 'mtimeNs'];
const NO_FOLLOW = WINDOWS ? 0 : constants.O_NOFOLLOW;

class StoreError extends Error {}

function filename(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 &&
    !/[<>:"/\\|?*\u0000-\u001f\u007f]/u.test(value) && !/[ .]$/.test(value) &&
    !DEVICE_NAME.test(value);
}

function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) ||
      (WINDOWS && !/^[a-z]:[\\/]/i.test(value))) {
    throw new StoreError('A local absolute path is required.');
  }
  const root = path.parse(value).root;
  const parts = value.slice(root.length).split(WINDOWS ? /[\\/]/ : '/').filter(Boolean);
  if (!parts.every(filename)) throw new StoreError('The path has an unsafe component.');
  return path.resolve(value);
}

function pathKey(value) {
  return WINDOWS ? value.toLowerCase() : value;
}

function atOrBelow(parent, target) {
  const relative = path.relative(pathKey(parent), pathKey(target));
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative));
}

function underTemp(value) {
  return value.split(path.sep).some(part => part.toLowerCase() === TEMP_DIR);
}

function selection(ids) {
  if (!Array.isArray(ids) || !Array.from(ids).every(id => typeof id === 'string' && ENTRY_ID.test(id))) {
    throw new StoreError('Select valid temporary file IDs.');
  }
  return [...new Set(ids)];
}

function entryPath(entry) {
  return path.join(entry.workspace, TEMP_DIR, entry.sessionId, entry.taskId, entry.name);
}

function statRecord(stat) {
  return STAT_FIELDS.map(field => String(stat[field]));
}

function exactMetadata(left, right) {
  return STAT_FIELDS.every((_, index) => left[index] === right[index]);
}

function sameFile(left, right) {
  return left[0] === right[0] && left[1] === right[1] && left[4] === right[4];
}

function validTime(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validEntry(entry) {
  return entry && typeof entry === 'object' && Object.keys(entry).length === 9 &&
    typeof entry.id === 'string' && ENTRY_ID.test(entry.id) &&
    typeof entry.sessionId === 'string' && ID.test(entry.sessionId) && filename(entry.sessionId) &&
    typeof entry.taskId === 'string' && ID.test(entry.taskId) && filename(entry.taskId) &&
    filename(entry.name) && entry.workspace === absolute(entry.workspace) && !underTemp(entry.workspace) &&
    validTime(entry.createdAt) && validTime(entry.lastUsedAt) && entry.lastUsedAt >= entry.createdAt &&
    typeof entry.revision === 'string' && ENTRY_ID.test(entry.revision) &&
    Array.isArray(entry.metadata) && entry.metadata.length === STAT_FIELDS.length &&
    entry.metadata.every(value => typeof value === 'string' && /^-?\d{1,21}$/.test(value)) &&
    BigInt(entry.metadata[1]) > 0n && validTime(Number(entry.metadata[3]));
}

async function maybeStat(target) {
  try {
    return await fs.lstat(target, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function checkRealPath(target) {
  if (pathKey(await fs.realpath(target)) !== pathKey(target)) {
    throw new StoreError('Symbolic links and reparse points are not allowed.');
  }
}

async function checkDirectory(target, { create = false } = {}) {
  const root = path.parse(target).root;
  const parts = target.slice(root.length).split(path.sep).filter(Boolean);
  let directory = root;
  for (const part of parts) {
    const next = path.join(directory, part);
    let stat = await maybeStat(next);
    if (!stat && create) {
      await checkWindowsPath(directory);
      try {
        await fs.mkdir(next, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      stat = await maybeStat(next);
    }
    if (!stat?.isDirectory() || stat.isSymbolicLink()) {
      throw new StoreError('A safe existing directory is required.');
    }
    directory = next;
  }
  await checkRealPath(directory);
  return directory;
}

async function checkedFile(target) {
  await checkDirectory(path.dirname(target));
  const stat = await maybeStat(target);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.ino === 0n) {
    throw new StoreError('A safe regular file is required.');
  }
  await checkRealPath(target);
  await checkWindowsPath(target);
  return stat;
}

async function readManifest(state, target) {
  try {
    if (!await maybeStat(target)) return new Map();
    const initial = await checkedFile(target);
    if (initial.size > MAX_MANIFEST) throw new Error();
    const handle = await fs.open(target, constants.O_RDONLY | NO_FOLLOW);
    let manifest;
    try {
      if (!exactMetadata(statRecord(initial), statRecord(await handle.stat({ bigint: true })))) throw new Error();
      const buffer = Buffer.alloc(Number(initial.size));
      if ((await handle.read(buffer, 0, buffer.length, 0)).bytesRead !== buffer.length ||
          !exactMetadata(statRecord(initial), statRecord(await handle.stat({ bigint: true })))) throw new Error();
      manifest = JSON.parse(buffer.toString('utf8'));
    } finally {
      await handle.close();
    }
    if (!manifest || Object.keys(manifest).length !== 2 || manifest.version !== 1 ||
        !Array.isArray(manifest.entries)) throw new Error();
    const entries = new Map();
    const paths = new Set();
    for (const entry of manifest.entries) {
      if (!validEntry(entry) || entries.has(entry.id)) throw new Error();
      const file = entryPath(entry);
      const directory = path.dirname(file);
      const key = pathKey(file);
      if (paths.has(key) || atOrBelow(state, directory) || atOrBelow(directory, state)) throw new Error();
      paths.add(key);
      entries.set(entry.id, entry);
    }
    return entries;
  } catch {
    throw new StoreError('The temporary file manifest is unsafe or unreadable.');
  }
}

async function saveManifest(state, target, entries) {
  const buffer = Buffer.from(JSON.stringify({ version: 1, entries: [...entries.values()] }));
  if (buffer.length > MAX_MANIFEST) throw new StoreError('The temporary file manifest is full.');
  await checkDirectory(state);
  const next = path.join(state, '.' + randomUUID() + '.manifest-part');
  const handle = await fs.open(next, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(buffer);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(next, target);
  } finally {
    await fs.unlink(next).catch(() => {});
  }
}

function resultFor(entry) {
  return { id: entry.id, path: entryPath(entry) };
}

function manifestFingerprint(entry) {
  return JSON.stringify(entry);
}

export function createTempStore({ stateDir, recycle, now = Date.now } = {}) {
  const state = absolute(stateDir);
  const recycler = recycle === undefined ? (target, entry) => recycleViaWindows(state, target, entry) : recycle;
  if (underTemp(state)) throw new StoreError('The state directory must be outside temporary files.');
  if (typeof recycler !== 'function' || typeof now !== 'function') {
    throw new StoreError('The temporary file store options are invalid.');
  }
  const manifest = path.join(state, MANIFEST);
  const lock = path.join(state, '.temp-store.lock');
  const previews = new WeakMap();
  const implicitPreview = new Map();

  function timestamp() {
    const value = now();
    const milliseconds = value instanceof Date ? value.getTime() : value;
    if (!validTime(milliseconds)) throw new StoreError('The temporary file clock is invalid.');
    return milliseconds;
  }

  async function locked(operation) {
    try {
      await checkDirectory(state, { create: true });
      await checkWindowsPath(state);
      const deadline = performance.now() + 10_000;
      for (;;) {
        try {
          await fs.mkdir(lock, { mode: 0o700 });
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          const stat = await maybeStat(lock);
          if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
            throw new StoreError('The temporary file lock is unsafe.');
          }
          if (performance.now() >= deadline) throw new StoreError('The temporary file store is busy.');
          await delay(25);
        }
      }
      try {
        return await operation(await readManifest(state, manifest));
      } finally {
        await fs.rmdir(lock);
      }
    } catch (error) {
      if (error instanceof StoreError) throw error;
      if (error.code === 'EEXIST') throw new StoreError('A file already exists at that location.');
      throw new StoreError('The temporary file operation could not be completed.');
    }
  }

  async function eligible(entry, at) {
    const days = Math.floor((at - entry.lastUsedAt) / DAY);
    if (days < 30) return null;
    let stat;
    try {
      stat = await checkedFile(entryPath(entry));
    } catch {
      return null;
    }
    if (!exactMetadata(entry.metadata, statRecord(stat))) return null;
    return { id: entry.id, name: entry.name, sessionId: entry.sessionId,
      bytes: Number(stat.size), days, workspace: entry.workspace };
  }

  function requireEntry(entries, id) {
    const entry = entries.get(id);
    if (!entry) throw new StoreError('The temporary file ID was not found.');
    return entry;
  }

  async function register({ workspace, sessionId, taskId, name, source }, adopt) {
    if (typeof sessionId !== 'string' || !ID.test(sessionId) || !filename(sessionId) ||
        typeof taskId !== 'string' || !ID.test(taskId) || !filename(taskId)) {
      throw new StoreError('Use valid session and task IDs.');
    }
    workspace = absolute(workspace);
    if (underTemp(workspace)) throw new StoreError('The workspace cannot be inside temporary files.');
    const directory = path.join(workspace, TEMP_DIR, sessionId, taskId);
    if (atOrBelow(directory, state) || atOrBelow(state, directory)) {
      throw new StoreError('The temporary directory must be separate from the state directory.');
    }
    let move = false;
    if (adopt) {
      source = absolute(source);
      if (!atOrBelow(workspace, source) || atOrBelow(state, source)) {
        throw new StoreError('Adopt a file inside the current workspace.');
      }
      move = pathKey(path.dirname(source)) !== pathKey(directory);
      if (move && underTemp(source)) {
        throw new StoreError('The file belongs to a different managed task directory.');
      }
      name = path.basename(source);
    }
    if (!filename(name)) throw new StoreError('Use a safe temporary filename.');
    return locked(async entries => {
      await checkDirectory(workspace);
      const original = move ? statRecord(await checkedFile(source)) : null;
      await checkDirectory(directory, { create: !adopt || move });
      await checkWindowsPath(directory);
      const createdAt = timestamp();
      const id = randomUUID();
      const entry = { id, workspace, sessionId, taskId, name, createdAt, lastUsedAt: createdAt,
        revision: randomUUID(), metadata: null };
      const target = entryPath(entry);
      if ([...entries.values()].some(candidate => pathKey(entryPath(candidate)) === pathKey(target))) {
        throw new StoreError('The temporary file is already registered.');
      }
      if (move) {
        if (await maybeStat(target)) throw new StoreError('A file already exists at that location.');
        await moveWithoutOverwrite(source, target, original);
      } else if (!adopt) {
        const handle = await fs.open(target, 'wx', 0o600);
        await handle.close();
      }
      try {
        entry.metadata = statRecord(await checkedFile(target));
        entries.set(id, entry);
        await saveManifest(state, manifest, entries);
        return resultFor(entry);
      } catch (error) {
        if (move) {
          try {
            const current = statRecord(await checkedFile(target));
            if (!sameFile(original, current)) throw new Error();
            await moveWithoutOverwrite(target, source, current);
          } catch {
            throw new StoreError('登记未完成，文件可能位于 ' + target + '。');
          }
        }
        throw error;
      }
    });
  }

  async function touchEntry(entries, entry) {
    const metadata = statRecord(await checkedFile(entryPath(entry)));
    if (!sameFile(metadata, entry.metadata)) throw new StoreError('The temporary file was replaced.');
    entry.metadata = metadata;
    entry.lastUsedAt = Math.max(timestamp(), entry.lastUsedAt);
    entry.revision = randomUUID();
    await saveManifest(state, manifest, entries);
    return resultFor(entry);
  }

  return {
    list() {
      return locked(async entries => {
        const at = timestamp();
        const rows = [];
        for (const entry of entries.values()) {
          const row = await eligible(entry, at);
          if (row) rows.push(row);
        }
        return rows;
      });
    },
    reserve(options) {
      return register(options ?? {}, false);
    },
    adopt(options) {
      return register(options ?? {}, true);
    },
    async touch({ id } = {}) {
      selection([id]);
      return locked(entries => touchEntry(entries, requireEntry(entries, id)));
    },
    async touchPath(filename) {
      const target = absolute(filename);
      if (!underTemp(target)) return null;
      return locked(entries => {
        const entry = [...entries.values()].find(item => pathKey(entryPath(item)) === pathKey(target));
        return entry ? touchEntry(entries, entry) : null;
      });
    },
    async preview(ids) {
      const requested = selection(ids);
      return locked(async entries => {
        const at = timestamp();
        const rows = [];
        const snapshot = new Map();
        for (const id of requested) {
          const entry = entries.get(id);
          const row = entry && await eligible(entry, at);
          if (row) {
            rows.push(row);
            snapshot.set(id, manifestFingerprint(entry));
          }
        }
        previews.set(rows, snapshot);
        // Bind the one-argument API to its first outstanding preview of each file.
        for (const [id, fingerprint] of snapshot) {
          if (!implicitPreview.has(id)) implicitPreview.set(id, fingerprint);
        }
        return rows;
      });
    },
    async recycle(ids, preview) {
      const requested = selection(ids);
      return locked(async entries => {
        const snapshot = preview === undefined ? implicitPreview : previews.get(preview);
        if (!snapshot) throw new StoreError('Preview the temporary files before recycling.');
        const at = timestamp();
        const recycled = [];
        const failed = [];
        for (const id of requested) {
          const expected = snapshot.get(id);
          snapshot.delete(id);
          if (implicitPreview.get(id) === expected) implicitPreview.delete(id);
          const entry = entries.get(id);
          if (!expected || !entry || manifestFingerprint(entry) !== expected || !await eligible(entry, at)) {
            failed.push({ id, error: 'The file is no longer eligible for this preview.' });
            continue;
          }
          try {
            const target = entryPath(entry);
            const status = await recycler(target, Object.freeze({ ...entry,
              metadata: Object.freeze([...entry.metadata]) }));
            if (status === false || await maybeStat(target)) throw new Error();
          } catch {
            failed.push({ id, error: 'The Recycle Bin could not accept this file.' });
            continue;
          }
          entries.delete(id);
          implicitPreview.delete(id);
          recycled.push(id);
          try {
            await saveManifest(state, manifest, entries);
          } catch {
            // The file is already in the bin. A stale record cannot authorize a later action.
            failed.push({ id, error: 'The file was recycled, but its manifest update failed.' });
          }
        }
        return { recycled, failed };
      });
    },
    async keep({ id, destination } = {}) {
      selection([id]);
      const parts = typeof destination === 'string' ? destination.split(/[\\/]/) : [];
      if (!parts.length || !parts.every(filename) || parts.some(part => part.toLowerCase() === TEMP_DIR)) {
        throw new StoreError('Use a workspace-relative file destination outside temporary files.');
      }
      return locked(async entries => {
        const entry = requireEntry(entries, id);
        const source = entryPath(entry);
        const target = path.join(entry.workspace, ...parts);
        if (atOrBelow(state, target) || !atOrBelow(entry.workspace, target)) {
          throw new StoreError('The destination must be inside the workspace and outside store state.');
        }
        await checkDirectory(path.dirname(target));
        await checkWindowsPath(path.dirname(target));
        if (await maybeStat(target)) throw new StoreError('A file already exists at that location.');
        const current = statRecord(await checkedFile(source));
        if (!sameFile(entry.metadata, current)) throw new StoreError('The temporary file was replaced.');
        await moveWithoutOverwrite(source, target, current);
        entries.delete(id);
        implicitPreview.delete(id);
        try {
          await saveManifest(state, manifest, entries);
        } catch {
          throw new StoreError('The file was preserved, but its manifest update failed.');
        }
        return { id, path: target };
      });
    },
  };
}

async function powershell(script, args) {
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) throw new StoreError('Windows file services are unavailable.');
  const executable = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encodedArgs = Buffer.from(JSON.stringify(args), 'utf8').toString('base64');
  const command = "$ErrorActionPreference = 'Stop'\n" +
    "$ProgressPreference = 'SilentlyContinue'\n" +
    "$storeArgs = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
    encodedArgs + "')))\n" + script;
  await runWindows(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand',
    Buffer.from(command, 'utf16le').toString('base64')]);
}

async function runWindows(executable, args) {
  await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: 'ignore' });
    const timeout = setTimeout(() => child.kill(), 30_000);
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new StoreError('Windows file services could not complete the operation.'));
    });
  });
}

async function checkWindowsPath(target) {
  if (!WINDOWS) return;
  try {
    await powershell(WINDOWS_PATH_CHECK + '\nAssert-PlainPath $storeArgs.path', { path: target });
  } catch {
    throw new StoreError('The path is unsafe or unavailable.');
  }
}

const WINDOWS_PATH_CHECK = String.raw`
function Assert-PlainPath([string]$target) {
  $root = [IO.Path]::GetPathRoot($target)
  $current = $root
  foreach ($component in $target.Substring($root.Length).Split('\', [StringSplitOptions]::RemoveEmptyEntries)) {
    $current = [IO.Path]::Combine($current, $component)
    if ([IO.File]::GetAttributes($current) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
  }
}
`;

// Use the dedicated Shell recycle transfer. The helper has no delete fallback.
const WINDOWS_RECYCLE_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class DshTempFileAction {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, out BasicInfo info, uint size);
    [StructLayout(LayoutKind.Sequential)]
    struct FileInfo {
        public uint Attributes, CreatedLo, CreatedHi, AccessLo, AccessHi, WriteLo, WriteHi;
        public uint Volume, SizeHi, SizeLo, Links, IndexHi, IndexLo;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct BasicInfo {
        public long Created, Accessed, Written, Changed;
        public uint Attributes;
    }
    const uint Directory = 0x10, ReparsePoint = 0x400, ReadAttributes = 0x80;
    const uint ShareRead = 1, ShareWrite = 2, ShareDelete = 4, OpenExisting = 3;
    const uint OpenReparsePoint = 0x00200000, BackupSemantics = 0x02000000;

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem {
        void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid,
            [MarshalAs(UnmanagedType.Interface)] out object result);
    }
    [ComImport, Guid("00adb003-bde9-45c6-8e29-d09f9353e108"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ITransferSource {
        void Advise(IntPtr sink, out uint cookie);
        void Unadvise(uint cookie);
        void SetProperties(IntPtr properties);
        void OpenItem(IShellItem source, uint flags, ref Guid iid, out IntPtr result);
        void MoveItem(IShellItem source, IShellItem parent, [MarshalAs(UnmanagedType.LPWStr)] string name,
            uint flags, out IShellItem result);
        [PreserveSig] int RecycleItem(IShellItem source, IShellItem parent, uint flags, out IShellItem result);
    }
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHCreateItemFromParsingName(string name, IntPtr context, ref Guid iid,
        [MarshalAs(UnmanagedType.Interface)] out IShellItem item);
    [DllImport("shell32.dll", PreserveSig = false)]
    static extern void SHGetKnownFolderItem(ref Guid folder, uint flags, IntPtr token, ref Guid iid,
        [MarshalAs(UnmanagedType.Interface)] out IShellItem item);

    static ulong Join(uint high, uint low) { return ((ulong)high << 32) | low; }

    static SafeFileHandle Open(string file, uint share) {
        SafeFileHandle handle = CreateFile(file, ReadAttributes, share, IntPtr.Zero,
            OpenExisting, OpenReparsePoint | BackupSemantics, IntPtr.Zero);
        if (handle.IsInvalid) {
            handle.Dispose();
            throw new Win32Exception();
        }
        return handle;
    }

    static FileInfo Info(SafeFileHandle handle) {
        FileInfo info;
        if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception();
        if ((info.Attributes & ReparsePoint) != 0) throw new IOException();
        return info;
    }

    static void PinParents(string file, List<SafeFileHandle> handles) {
        var parents = new Stack<string>();
        for (string parent = Path.GetDirectoryName(file); !String.IsNullOrEmpty(parent);
            parent = Path.GetDirectoryName(parent)) {
            if (parent != Path.GetPathRoot(parent)) parents.Push(parent);
        }
        while (parents.Count > 0) {
            var handle = Open(parents.Pop(), ShareRead | ShareWrite);
            handles.Add(handle);
            if ((Info(handle).Attributes & Directory) == 0) throw new IOException();
        }
    }

    static void Recycle(string source) {
        var root = new DriveInfo(Path.GetPathRoot(source));
        if (root.DriveType != DriveType.Fixed) throw new IOException();
        var shellItemIid = typeof(IShellItem).GUID;
        var transferIid = typeof(ITransferSource).GUID;
        var transferHandler = new Guid("d5e346a1-f753-4932-b403-4574800e2498");
        var recycleFolder = new Guid("b7534046-3ecb-4c18-be4e-64cd4cb7d6ac");
        IShellItem file, parent, bin, recycled;
        SHCreateItemFromParsingName(source, IntPtr.Zero, ref shellItemIid, out file);
        SHCreateItemFromParsingName(Path.GetDirectoryName(source), IntPtr.Zero, ref shellItemIid, out parent);
        SHGetKnownFolderItem(ref recycleFolder, 0, IntPtr.Zero, ref shellItemIid, out bin);
        object handler;
        parent.BindToHandler(IntPtr.Zero, ref transferHandler, ref transferIid, out handler);
        int result = ((ITransferSource)handler).RecycleItem(file, bin, 0, out recycled);
        if (result < 0) Marshal.ThrowExceptionForHR(result);
    }

    [STAThread]
    public static int Main(string[] args) {
        if (args.Length != 7) return 1;
        var source = args[0];
        var handles = new List<SafeFileHandle>();
        try {
            PinParents(source, handles);
            using (var handle = Open(source, ShareRead | ShareWrite | ShareDelete)) {
                var info = Info(handle);
                BasicInfo basic;
                if (!GetFileInformationByHandleEx(handle, 0, out basic,
                    (uint)Marshal.SizeOf(typeof(BasicInfo)))) throw new Win32Exception();
                var actual = new string[] {
                    info.Volume.ToString(CultureInfo.InvariantCulture),
                    Join(info.IndexHi, info.IndexLo).ToString(CultureInfo.InvariantCulture),
                    Join(info.SizeHi, info.SizeLo).ToString(CultureInfo.InvariantCulture),
                    basic.Created.ToString(CultureInfo.InvariantCulture),
                    basic.Changed.ToString(CultureInfo.InvariantCulture),
                    basic.Written.ToString(CultureInfo.InvariantCulture)
                };
                if ((info.Attributes & Directory) != 0 || info.Links != 1) throw new IOException();
                for (int index = 0; index < actual.Length; index++) {
                    if (actual[index] != args[index + 1]) throw new IOException();
                }
                Recycle(source);
            }
            return 0;
        } catch {
            return 1;
        } finally {
            for (int index = handles.Count - 1; index >= 0; index--) handles[index].Dispose();
        }
    }
}
`;

function filetime(ns) {
  return String(BigInt(ns) / 100n + 116_444_736_000_000_000n);
}

async function recycleViaWindows(state, target, entry) {
  if (!WINDOWS) throw new StoreError('The Windows Recycle Bin is unavailable.');
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) throw new StoreError('Windows file services are unavailable.');
  const framework = process.arch === 'ia32' ? 'Framework' : 'Framework64';
  const compiler = path.join(root, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
  await checkWindowsPath(state);
  const scratch = await fs.mkdtemp(path.join(state, '.recycle-'));
  const source = path.join(scratch, 'Recycle.cs');
  const executable = path.join(scratch, 'Recycle.exe');
  try {
    await fs.writeFile(source, WINDOWS_RECYCLE_SOURCE, { flag: 'wx', mode: 0o600 });
    await runWindows(compiler, ['/nologo', '/target:exe', '/out:' + executable, source]);
    const [dev, ino, , size, birthtime, ctime, mtime] = entry.metadata;
    await runWindows(executable, [target, dev, ino, size, filetime(birthtime), filetime(ctime), filetime(mtime)]);
  } finally {
    for (const file of [source, executable]) await fs.unlink(file).catch(() => {});
    await fs.rmdir(scratch).catch(() => {});
  }
}

async function moveWithoutOverwrite(source, target, current) {
  if (WINDOWS) {
    const [, , , size, birthtime, , mtime] = current;
    try {
      await powershell(WINDOWS_PATH_CHECK + String.raw`
Assert-PlainPath $storeArgs.source
Assert-PlainPath ([IO.Path]::GetDirectoryName($storeArgs.target))
$file = [IO.FileInfo]::new($storeArgs.source)
if ($file.Length -ne [long]$storeArgs.size -or
    $file.CreationTimeUtc.ToFileTimeUtc() -ne [long]$storeArgs.created -or
    $file.LastWriteTimeUtc.ToFileTimeUtc() -ne [long]$storeArgs.written) { exit 1 }
[IO.File]::Move($storeArgs.source, $storeArgs.target)
`, { source, target, size, created: filetime(birthtime), written: filetime(mtime) });
    } catch {
      if (await maybeStat(target)) throw new StoreError('A file already exists at that location.');
      throw new StoreError('The file could not be moved safely.');
    }
    return;
  }
  // Node rename overwrites on POSIX. Linking creates the destination exclusively.
  await fs.link(source, target);
  const original = await maybeStat(source);
  const linked = await maybeStat(target);
  if (!original?.isFile() || !linked?.isFile() || original.nlink !== 2n ||
      !sameFile(current, statRecord(original)) || !sameFile(current, statRecord(linked))) {
    throw new StoreError('The file changed while it was being preserved.');
  }
  try {
    await fs.unlink(source);
  } catch {
    throw new StoreError('The destination was created, but the original link could not be removed.');
  }
}
