import { RepoPlatform } from '@issue-resolver/shared';
import { loadConfig } from '../src/config';
import { createDb, dbPathFromEnv } from '../src/db/client';
import { issueRepositories } from '../src/db/schema';
import { BitbucketResolver } from '../src/repo-resolver/bitbucket';
import {
  bitbucketProjectRepo,
  DEFAULT_BITBUCKET_HOST,
  detectPlatform,
  hostOf,
  isBitbucketCloudHost,
} from '../src/repo-resolver/url';

async function main(): Promise<void> {
  const db = createDb(dbPathFromEnv(process.env));
  const rows = db
    .select({ url: issueRepositories.repository_url })
    .from(issueRepositories)
    .all();
  const urls = [...new Set(rows.map((row) => row.url))];
  const config = loadConfig(process.env);
  for (const url of urls) {
    try {
      if (detectPlatform(url) !== RepoPlatform.bitbucket) continue;
      const host = hostOf(url) || DEFAULT_BITBUCKET_HOST;
      if (isBitbucketCloudHost(host)) continue;
      const { project, repo } = bitbucketProjectRepo(url);
      const resolver = new BitbucketResolver(
        config.BITBUCKET_TOKEN,
        host,
        config.BITBUCKET_USERNAME,
        config.BITBUCKET_PASSWORD,
      );
      const deleted = await resolver.sweepWriteTestBranches(project, repo);
      console.log(`${project}/${repo}: deleted ${deleted} write-test branches`);
    } catch (error) {
      console.error(
        `${url}: sweep failed`,
        error instanceof Error ? error.message : error,
      );
    }
  }
}

void main();
