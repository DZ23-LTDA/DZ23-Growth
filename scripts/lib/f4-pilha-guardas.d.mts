import type { Stats } from 'node:fs';

export function assertLocalDockerImage(image: string, run?: (command: string, args: string[], options?: unknown) => unknown): void;
export function createPrivateRunDir(dir: string): void;
export function writePrivateFile(path: string, content: string): void;
export function assertPrivateFile(path: string, options?: { platform?: NodeJS.Platform; stat?: (path: string) => Pick<Stats, 'mode'> }): void;
