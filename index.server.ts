import { contributeAgentTools } from "./server/native-tools";
import { displayPreferences } from "./shared/display";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildCensus, clearCensusCaches } from "./server/census";
import { getIndexStatus, requestSync, stopIndexer } from "./server/indexer";
import { abortAllSearches, runSearch } from "./server/search";
import { clearTranscriptCaches } from "./server/transcripts";
import { attachSearch, hostIdentity, indexStatus, listHistory, readExcerpt, restoreAgent, searchHistory } from "./shared/contracts";
import { searchAttachments } from "./server/attach";
import { excerptForAgent } from "./server/excerpt";
import { serverId } from "./server/sessions";
import { restoreArchivedAgent } from "./server/restore-agent";

export default function contribute(server: PluginServerContext) {
  const removeTools = contributeAgentTools(server);
  server.registerSettings(displayPreferences);
  server.handle(hostIdentity, async () => ({ serverId: await serverId(), protocol: 1 as const }));
  server.handle(restoreAgent, async ({ agentId }, { paseo }) => {
    await restoreArchivedAgent(agentId, paseo);
    return { agentId };
  });
  server.handle(listHistory, async (input) => {
    const startedAt = Date.now();
    const period = input?.period ?? "all";
    const census = await buildCensus({ period });
    console.log(
      `[agents-history] list period=${period} agents=${census.agents.length} durationMs=${Date.now() - startedAt}`,
    );
    return census;
  });
  server.handle(searchHistory, (input) => runSearch(input));
  server.handle(indexStatus, () => getIndexStatus());
  server.handle(readExcerpt, ({ agentId, fileName, ...options }) => excerptForAgent(agentId, fileName, options));
  server.handle(attachSearch, ({ query }) => searchAttachments(query));
  const startupTimer = setTimeout(() => {
    requestSync("startup");
  }, 500);
  startupTimer.unref();
  return async () => {
    clearTimeout(startupTimer);
    removeTools();
    abortAllSearches();
    await stopIndexer();
    clearCensusCaches();
    clearTranscriptCaches();
  };
}
