/**
 * Real-filesystem tests for the task.pending scanner's walk: it starts at the
 * glob's static folder and prunes the folders a file.changed watcher skips.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCueTaskScanner, scanTaskFilesNow } from '../../../main/cue/cue-task-scanner';
import type { CueEvent } from '../../../main/cue/cue-types';

const TASK = '- [ ] do it\n';

describe('scanTaskFilesNow on a real tree', () => {
	let root: string;

	const write = (rel: string, content = TASK) => {
		const abs = path.join(root, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content);
	};

	const scanned = (glob: string) =>
		scanTaskFilesNow(root, glob)
			.map((f) => f.relPath.split(path.sep).join('/'))
			.sort();

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-task-scan-'));
		write('tasks/a.md');
		write('docs/b.md');
		write('node_modules/dep/README.md');
		write('.git/x.md');
		write('.next/cache.md');
		write('target/CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55\n');
		write('target/doc/crate/README.md');
		write('cargo-home/registry/CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55\n');
		write('cargo-home/registry/src/x/README.md');
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('skips dependency, VCS, .next and tagged cache folders for **/*.md', () => {
		expect(scanned('**/*.md')).toEqual(['docs/b.md', 'tasks/a.md']);
	});

	it('still matches a folder the glob names', () => {
		expect(scanned('node_modules/**/*.md')).toEqual(['node_modules/dep/README.md']);
		expect(scanned('target/doc/**/*.md')).toEqual(['target/doc/crate/README.md']);
	});

	it('only walks below the static folder of the glob', () => {
		expect(scanned('tasks/**/*.md')).toEqual(['tasks/a.md']);
	});

	it('scans outside the excluded folder for a negated glob', () => {
		expect(scanned('!docs/**/*.md')).toEqual(['tasks/a.md']);
	});

	it('keeps .next when the glob names it after a wildcard', () => {
		write('app/.next/nested.md');
		expect(scanned('**/.next/*.md')).toEqual(['.next/cache.md', 'app/.next/nested.md']);
	});

	it.each(['tasks/**/*.md', '!docs/**/*.md'])(
		'fires for new and returning task files after startup with %s',
		async (watchGlob) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
			const onEvent = vi.fn();
			const stop = createCueTaskScanner({
				watchGlob,
				pollMinutes: 1,
				projectRoot: root,
				onEvent,
				onLog: vi.fn(),
				triggerName: 'returning',
			});
			try {
				await vi.advanceTimersByTimeAsync(2_000);
				expect(onEvent).not.toHaveBeenCalled();
				fs.unlinkSync(path.join(root, 'tasks/a.md'));
				await vi.advanceTimersByTimeAsync(60_000);
				write('tasks/a.md', `${TASK}- [ ] returned\n`);
				write('tasks/new.md');
				await vi.advanceTimersByTimeAsync(60_000);
				expect(onEvent.mock.calls.map(([event]) => event.payload.filename).sort()).toEqual([
					'a.md',
					'new.md',
				]);
				await vi.advanceTimersByTimeAsync(60_000);
				expect(onEvent).toHaveBeenCalledTimes(2);
			} finally {
				stop();
			}
		}
	);

	it('returns nothing when the static folder does not exist yet', () => {
		expect(scanned('missing/**/*.md')).toEqual([]);
	});

	describe.skipIf(process.platform === 'win32')('a static folder reached through a symlink', () => {
		let outside: string;

		beforeEach(() => {
			outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-task-outside-'));
			fs.writeFileSync(path.join(outside, 'secret.md'), `${TASK}- [ ] outside\n`);
		});

		afterEach(() => {
			fs.rmSync(outside, { recursive: true, force: true });
		});

		it('hostile: never reads files outside the project', () => {
			fs.symlinkSync(outside, path.join(root, 'linked'));
			expect(scanned('linked/**/*.md')).toEqual([]);
			expect(scanned('linked/*.md')).toEqual([]);
		});

		it('hostile: a symlinked ancestor of the static folder is outside too', () => {
			fs.mkdirSync(path.join(outside, 'deep'));
			fs.writeFileSync(path.join(outside, 'deep', 'more.md'), TASK);
			fs.symlinkSync(outside, path.join(root, 'linked'));
			expect(scanned('linked/deep/*.md')).toEqual([]);
		});

		it('still scans a symlink that stays inside the project', () => {
			fs.symlinkSync(path.join(root, 'tasks'), path.join(root, 'alias'));
			expect(scanned('alias/*.md')).toEqual(['alias/a.md']);
		});

		it('hostile: the polling scanner never fires for an outside file', async () => {
			fs.symlinkSync(outside, path.join(root, 'linked'));
			vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
			const onEvent = vi.fn();
			const stop = createCueTaskScanner({
				watchGlob: 'linked/**/*.md',
				pollMinutes: 1,
				projectRoot: root,
				onEvent,
				onLog: vi.fn(),
				triggerName: 'outside',
			});
			try {
				await vi.advanceTimersByTimeAsync(2_000);
				fs.writeFileSync(path.join(outside, 'secret.md'), `${TASK}- [ ] changed\n`);
				fs.writeFileSync(path.join(outside, 'new.md'), TASK);
				await vi.advanceTimersByTimeAsync(60_000);
				expect(onEvent).not.toHaveBeenCalled();
			} finally {
				stop();
			}
		});
	});

	it('walks a folder whose name only starts with ..', () => {
		write('..notes/n.md');
		expect(scanned('..notes/*.md')).toEqual(['..notes/n.md']);
	});

	it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
		'hostile: a folder that cannot be listed for one poll keeps its hashes',
		async () => {
			const locked = path.join(root, 'tasks', 'sub');
			write('tasks/sub/x.md');
			const events: CueEvent[] = [];
			vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
			const stop = createCueTaskScanner({
				watchGlob: 'tasks/**/*.md',
				pollMinutes: 1,
				projectRoot: root,
				onEvent: (e) => events.push(e),
				onLog: () => {},
				triggerName: 'perm',
			});
			try {
				await vi.advanceTimersByTimeAsync(2_000); // seeds both files
				fs.chmodSync(locked, 0o000);
				await vi.advanceTimersByTimeAsync(60_000); // sub/ unreadable
				fs.chmodSync(locked, 0o755);
				fs.writeFileSync(path.join(locked, 'x.md'), `${TASK}- [ ] another\n`);
				await vi.advanceTimersByTimeAsync(60_000);
				// Had its hash been dropped, this change would be seeded in silence.
				expect(events.map((e) => path.basename(String(e.payload.path)))).toEqual(['x.md']);
			} finally {
				stop();
				fs.chmodSync(locked, 0o755);
				vi.useRealTimers();
			}
		}
	);

	it('throws when the project root itself cannot be read', () => {
		expect(() => scanTaskFilesNow(path.join(root, 'nope'), '**/*.md')).toThrow();
	});

	it('hostile: never lists a large tagged tree', () => {
		const spy = fs.readdirSync;
		const visited: string[] = [];
		for (let i = 0; i < 200; i++) write(`target/debug/build/c${i}/out/notes.md`);
		(fs as { readdirSync: unknown }).readdirSync = ((dir: fs.PathLike, opts: unknown) => {
			visited.push(String(dir));
			return (spy as (d: fs.PathLike, o: unknown) => unknown)(dir, opts);
		}) as typeof fs.readdirSync;
		try {
			expect(scanned('**/*.md')).toEqual(['docs/b.md', 'tasks/a.md']);
		} finally {
			(fs as { readdirSync: unknown }).readdirSync = spy;
		}
		expect(visited.some((d) => d.includes(`${path.sep}target`))).toBe(false);
	});

	it('hostile: a glob that climbs out of the project finds nothing outside it', () => {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-task-out-'));
		try {
			fs.writeFileSync(path.join(outside, 'secret.md'), TASK);
			const rel = path.relative(root, outside).split(path.sep).join('/');
			expect(scanned(`${rel}/*.md`)).toEqual([]);
		} finally {
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});
	it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
		'hostile: a folder unreadable at startup is seeded when it can be read, then fires for new files',
		async () => {
			const locked = path.join(root, 'tasks', 'sub');
			write('tasks/sub/x.md');
			write('tasks/sub/y.md');
			fs.chmodSync(locked, 0o000);
			const events: CueEvent[] = [];
			const logs: string[] = [];
			vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
			const stop = createCueTaskScanner({
				watchGlob: 'tasks/**/*.md',
				pollMinutes: 1,
				projectRoot: root,
				onEvent: (e) => events.push(e),
				onLog: (_level, message) => logs.push(message),
				triggerName: 'recover',
			});
			try {
				await vi.advanceTimersByTimeAsync(2_000); // startup: sub/ cannot be listed
				fs.chmodSync(locked, 0o755);
				await vi.advanceTimersByTimeAsync(60_000); // readable again: seed, do not fire
				expect(events).toEqual([]);
				expect(logs.some((m) => m.includes('seeded task file') && m.includes('x.md'))).toBe(true);

				write('tasks/sub/new.md');
				fs.writeFileSync(path.join(locked, 'x.md'), `${TASK}- [ ] edited\n`);
				await vi.advanceTimersByTimeAsync(60_000);
				expect(events.map((e) => path.basename(String(e.payload.path))).sort()).toEqual([
					'new.md',
					'x.md',
				]);
			} finally {
				stop();
				fs.chmodSync(locked, 0o755);
				vi.useRealTimers();
			}
		}
	);

	it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
		'hostile: a still-locked folder below a recovered one keeps waiting for its seed',
		async () => {
			const outer = path.join(root, 'tasks', 'sub');
			const inner = path.join(outer, 'inner');
			write('tasks/sub/x.md');
			write('tasks/sub/inner/z.md');
			fs.chmodSync(inner, 0o000);
			fs.chmodSync(outer, 0o000);
			const events: CueEvent[] = [];
			vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
			const stop = createCueTaskScanner({
				watchGlob: 'tasks/**/*.md',
				pollMinutes: 1,
				projectRoot: root,
				onEvent: (e) => events.push(e),
				onLog: () => {},
				triggerName: 'nested',
			});
			try {
				await vi.advanceTimersByTimeAsync(2_000); // startup: sub/ locked
				fs.chmodSync(outer, 0o755);
				await vi.advanceTimersByTimeAsync(60_000); // sub/ seeded; inner/ still locked
				fs.chmodSync(inner, 0o755);
				await vi.advanceTimersByTimeAsync(60_000); // inner/ seeded, not fired
				expect(events).toEqual([]);
			} finally {
				stop();
				fs.chmodSync(inner, 0o755);
				fs.chmodSync(outer, 0o755);
				vi.useRealTimers();
			}
		}
	);
});
