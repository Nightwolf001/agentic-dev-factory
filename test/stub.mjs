// The stand-in programs of the tests (docker, claude, gh, ...). macOS takes about 0.3 s over the first start of a script it has not seen,
// and the fixtures write hundreds of them, so a stand-in is a link to one fixed script (test/stubs/) that reads the body beside it. `$0`,
// the arguments and `exit` are the same in the body as in a script of its own.
import fs from 'node:fs';
import path from 'node:path';

const SHELL = /^#!\/bin\/(sh|bash)\n/;

// Writes the stand-in `file` with the script `text`, replacing one that is there (a script of another interpreter than sh or bash is
// written as it is). A write to `file` itself would go through the link
// to the shared script, so a stand-in is changed only here.
export function writeStub(file, text) {
	const shell = SHELL.exec(text)?.[1];
	fs.rmSync(file, { force: true });
	if (shell) {
		fs.writeFileSync(`${file}.body`, text);
		fs.symlinkSync(path.join(import.meta.dirname, 'stubs', shell), file);
	} else fs.writeFileSync(file, text, { mode: 0o755 });
}

// The script a stand-in runs, for a test that changes one line of it.
export const readStub = (file) => fs.readFileSync(`${file}.body`, 'utf8');
