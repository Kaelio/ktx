import { type SimpleGit, simpleGit } from 'simple-git';
import { sanitizedGitEnv } from '../core/git-env.js';

export function createSimpleGit(baseDir?: string): SimpleGit {
  const env = sanitizedGitEnv();
  // simple-git rejects any GIT_ variable passed to `.env()` that is not listed in `allowEnvironment`.
  return simpleGit({
    baseDir,
    allowEnvironment: Object.keys(env),
  }).env(env);
}
