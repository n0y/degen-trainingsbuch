/**
 * The "age" of a file for the question "is the target older than the source?" (translate-components.ts).
 *
 * - A file with uncommitted changes, an untracked file or a file that is ignored by Git (not in Git at all) is as
 *   old as its modification time (mtime).
 * - Any other file is as old as the newest commit that touched it (committer time). That does not change when the
 *   file is checked out again, in contrast to the mtime.
 *
 * Git is asked once (git status + git log) for a set of directories, not once per file. If Git is not available (or
 * the directory is not in a repository), the mtime is used for all files and a warning is printed.
 */
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;

export type TimeBasis = "commit" | "mtime";

export interface FileTime {
    /** Milliseconds since the epoch. */
    time: number;
    basis: TimeBasis;
}

export interface FileTimes {
    /** The time of a file (path relative to the working directory or absolute). The file must exist. */
    of(file: string): FileTime;
}

function git(cwd: string, args: string[]): string {
    return execFileSync("git", ["-c", "core.quotePath=false", ...args], {cwd, encoding: "utf8", maxBuffer: MAX_OUTPUT_BYTES, stdio: ["ignore", "pipe", "pipe"]});
}

/** Path as Git writes it: relative to the top level of the repository, with "/". */
function gitPath(topLevel: string, file: string): string {
    return path.relative(topLevel, path.resolve(file)).split(path.sep).join("/");
}

/** Paths with uncommitted changes (modified, added, deleted, untracked) below the given directories. */
function dirtyPaths(topLevel: string, directories: string[]): Set<string> {
    const output = git(topLevel, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", ...directories]);
    const paths = new Set<string>();
    for (const entry of output.split("\0")) {
        if (entry.length > 3) paths.add(entry.slice(3)); // "XY path"
    }
    return paths;
}

/** Time (seconds) of the newest commit per path below the given directories. */
function commitTimes(topLevel: string, directories: string[]): Map<string, number> {
    const output = git(topLevel, ["log", "--no-renames", "--name-only", "--format=@%ct", "--", ...directories]);
    const times = new Map<string, number>();
    let current: number | undefined;
    for (const line of output.split("\n")) {
        if (line.startsWith("@")) current = Number(line.slice(1));
        else if (line !== "" && current !== undefined && !times.has(line)) times.set(line, current); // log is newest first
    }
    return times;
}

/** File times for all files below the given directories (relative to the working directory or absolute). */
export function createFileTimes(directories: string[]): FileTimes {
    const mtimeOnly: FileTimes = {of: (file) => ({time: fs.statSync(file).mtimeMs, basis: "mtime"})};
    try {
        const topLevel = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
        const relative = directories.map((directory) => gitPath(topLevel, directory));
        const dirty = dirtyPaths(topLevel, relative);
        const commits = commitTimes(topLevel, relative);
        return {
            of(file) {
                const mtime = fs.statSync(file).mtimeMs;
                const key = gitPath(topLevel, file);
                const commit = commits.get(key);
                if (dirty.has(key) || commit === undefined) return {time: mtime, basis: "mtime"};
                return {time: commit * 1000, basis: "commit"};
            },
        };
    } catch (error) {
        console.warn(`WARN: Git is not usable here (${error instanceof Error ? error.message.split("\n")[0] : String(error)}), using the modification time of the files.`);
        return mtimeOnly;
    }
}

/** Human readable form for log output, e.g. "commit 2026-05-01 10:00:00". */
export function formatFileTime({time, basis}: FileTime): string {
    return `${basis} ${new Date(time).toISOString().replace("T", " ").slice(0, 19)}Z`;
}
