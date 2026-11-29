import { Tool } from '../types.js'
import type { ToolContext, ToolResult } from '../types.js'
import { success, failure, clamp } from '../helpers.js'
import { coreFetch, coreHeaders, coreHttpBase } from '../../connection.js'

// Literature and API-doc search. Both go through Core's search gateway rather
// than calling arXiv or MDN directly, so the network policy and the cache live
// in one place.
//
// These two moved out of tools.ts first because they are the cleanest example
// of the shape: no shared state, no shell, one dependency on Core.

function readSearchResults(body: any, limit: number): Array<Record<string, any>> {
  if (!Array.isArray(body?.results)) return []
  return body.results.slice(0, limit).map((item: any) => ({
    title: item.title || '',
    url: item.url || '',
    snippet: item.snippet || '',
    source: item.engine || '',
    ...(item.authors?.length ? { authors: item.authors } : {}),
    ...(item.year ? { year: item.year } : {}),
    ...(item.venue ? { venue: item.venue } : {}),
  }))
}

export class PaperSearchTool extends Tool {
  get name(): string { return 'papersearch'; }
  get description(): string { return 'Search academic papers (arXiv, Crossref, OpenAlex). Returns title, authors, year, venue, URL and an abstract snippet so results can be cited.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['query'], properties: {
      query: { type: 'string' }, numResults: { type: 'integer', minimum: 1, maximum: 20 },
    }};
  }
  async execute(args: Record<string, any>, context?: ToolContext): Promise<ToolResult> {
    try {
      if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('query is required');
      const limit = clamp(args.numResults, 6, 1, 20);
      const endpoint = new URL(`${coreHttpBase()}/api/search/papers`);
      endpoint.searchParams.set('q', args.query);
      endpoint.searchParams.set('n', String(limit));
      const timeout = AbortSignal.timeout(30000);
      const signal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout;
      const response = await coreFetch(endpoint.toString(), { headers: coreHeaders(), signal });
      if (!response.ok) throw new Error(`paper search returned ${response.status}`);
      return success({ query: args.query, results: readSearchResults(await response.json(), limit) });
    } catch (error) { return failure(error); }
  }
}

export class ApiDocSearchTool extends Tool {
  get name(): string { return 'apidocsearch'; }
  get description(): string { return 'Search API documentation (MDN, Microsoft Learn, Stack Overflow, official doc sites). Use for library/API signatures, usage and examples.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['query'], properties: {
      query: { type: 'string' }, numResults: { type: 'integer', minimum: 1, maximum: 20 },
    }};
  }
  async execute(args: Record<string, any>, context?: ToolContext): Promise<ToolResult> {
    try {
      if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('query is required');
      const limit = clamp(args.numResults, 6, 1, 20);
      const endpoint = new URL(`${coreHttpBase()}/api/search/apidocs`);
      endpoint.searchParams.set('q', args.query);
      endpoint.searchParams.set('n', String(limit));
      const timeout = AbortSignal.timeout(30000);
      const signal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout;
      const response = await coreFetch(endpoint.toString(), { headers: coreHeaders(), signal });
      if (!response.ok) throw new Error(`api docs search returned ${response.status}`);
      return success({ query: args.query, results: readSearchResults(await response.json(), limit) });
    } catch (error) { return failure(error); }
  }
}

/**
 * Look a name up where the name is the key.
 *
 * A handle or a package name is a string with no linguistic signal, which is why the web
 * engines answer it with whatever it might have been a typo for: a query for a GitHub handle
 * came back as pages about Riemann, a video site and a forum. The registries answer it
 * directly instead — the name is either registered there or it is not — so this tool exists to
 * be used *before* a web search whenever the query looks like an identifier.
 */
export class PackageSearchTool extends Tool {
  get name(): string { return 'packagesearch'; }
  get description(): string {
    return 'Look up an exact name in GitHub, GitLab, npm, PyPI and crates.io. Use this before a web search when the query is a single token that looks like a username, package name, module path or repository slug — an identifier is not a phrase, and web engines answer it with near-miss guesses. Returns a hit only for a real registration; an empty list means this name is not registered there (never that it does not exist anywhere).';
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['name'], properties: {
      name: { type: 'string', description: 'The exact identifier: a user handle, package name or repo slug. One token, no spaces.' },
      numResults: { type: 'integer', minimum: 1, maximum: 20 },
    }};
  }
  async execute(args: Record<string, any>, context?: ToolContext): Promise<ToolResult> {
    try {
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name) throw new Error('name is required');
      const limit = clamp(args.numResults, 10, 1, 20);
      const endpoint = new URL(`${coreHttpBase()}/api/search/packages`);
      endpoint.searchParams.set('q', name);
      endpoint.searchParams.set('n', String(limit));
      const timeout = AbortSignal.timeout(30000);
      const signal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout;
      const response = await coreFetch(endpoint.toString(), { headers: coreHeaders(), signal });
      if (!response.ok) throw new Error(`package search returned ${response.status}`);
      const body = await response.json();
      const results = readSearchResults(body, limit);
      return success({
        name,
        // The distinction matters to the caller: "no hits" and "could not reach the registry"
        // are different answers, and only one of them says anything about the name.
        found: results.length > 0,
        searched: ['github', 'gitlab', 'npm', 'pypi', 'crates'],
        results,
        errors: Array.isArray(body?.errors) ? body.errors : [],
      });
    } catch (error) { return failure(error); }
  }
}
