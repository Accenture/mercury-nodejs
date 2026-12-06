/**
 * The essential built-in tools for agent loops - files inside one workspace, the web inside an
 * allowlist of sites, the agent's knowledge graph inside one database, and a clock - as composable
 * functions of a pack extension (RFC-0013; the engines' draft-design-specs/agent-essential-tools.md).
 * A graph's agent loop (`llm.run`) names a route of this application in its tool catalog, the engine
 * reaches the route through declarative Event-over-HTTP like any other function, and the model's
 * arguments arrive as the event body. The loop, the catalog and the graph see nothing special about a
 * built-in tool: a route names the capability (`file.read`, `web.fetch`), never the implementation.
 *
 * The sandbox is deployment configuration, never an argument of a call:
 *
 * - `tools.file.root` names the one directory tree the file tools may touch (`file.read`,
 *   `file.write`, `file.list`, `file.search`, and `file.extract` when mammoth and pdfjs-dist are
 *   installed). Every path is relative to it, resolved with symbolic links followed, and refused
 *   when the result is outside the root. A search by regular expression runs in a worker thread,
 *   ended at `tools.file.search.timeout.ms`.
 * - `tools.web.allow` names the host patterns the two web tools may reach (`web.fetch`, `web.crawl`),
 *   over https unless a host is listed with `http://`; an address in a loopback, private, link-local
 *   or multicast range is refused unless `tools.web.allow.private=true`, and every redirect is
 *   checked again. A URL is read by the tools' own rules, the same in both packs.
 * - `tools.graph.uri` names the one graph database the four knowledge-graph tools reach over the Bolt
 *   protocol (`graph.schema`, `graph.query` in a read transaction; `graph.write` and `graph.ingest`
 *   only when `tools.graph.write=true`, deletion only when `tools.graph.delete=true`); neo4j-driver
 *   is the driver, installed by the application that runs the tools.
 * - `time.now` reads nothing and registers unless `tools.time=false`.
 *
 * A tool whose sandbox is not configured does not register, so an unconfigured tool is a 404 to the
 * loop's pre-flight check, not an open door. Every tool refuses an argument outside its sandbox with
 * a 400 that names the rule - the loop returns it to the model as that call's error, and the node
 * never fails because of a tool. Results are text, capped by the tool's own limits, and data a model
 * reads, never an instruction the loop obeys.
 *
 * Run:  node dist/src/cli.js extensions/agent-tools/agent-tools.mjs -Dtools.file.root=/srv/workspace
 *
 * Each tool ships the catalog row an author copies onto the graph (the name the model sees, the
 * description, the input schema, the route and the write mark); `describe` prints them and says
 * which tools register under the current configuration:
 *
 *       node extensions/agent-tools/agent-tools.mjs describe [name ...]
 *
 * The same rows are kept as files under catalog/ next to this module, byte for byte the files the
 * Python twin (mercury-python extensions/agent-tools) carries.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { mkdir, open, opendir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { AppException, appConfig, defaultRegistry, getLogger, isoUtc, loadConfig, maskUrl, platform, preload, VERSION } from 'mercury-composable';

const defaultLog = getLogger('agent-tools');

// --- the contract's defaults and limits -----------------------------------------------------

export const INSTANCES = 10;
export const USER_AGENT = `Mercury-Composable-AgentTools/${VERSION} (+https://github.com/Accenture/mercury-composable)`;
// the token robots.txt rules are matched against
export const ROBOTS_AGENT = 'MercuryComposable';

// how a number is read, the same in both packs: the largest whole number both hold exactly
// (2**53 - 1) - above it this pack's numbers round, and the twins would read two different numbers
// from one value
export const MAX_WHOLE = Number.MAX_SAFE_INTEGER;
// the longest wait both packs' timers hold, in milliseconds (2**31 - 1, about 24.8 days): this
// pack's timers keep a delay in 32 bits with a sign and fire at once on a longer one
export const MAX_TIMER_MS = 2147483647;
// the white space ignored around a number, a switch and an entry of a list: the characters
// JavaScript's trim() and Python's str.strip() both take for white space, so neither pack accepts
// a character the other refuses
const BLANKS = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000';
// a run of the digits 0 to 9 and nothing else: \d is those only here
const DIGITS = /^\d+$/;

// files: the workspace and its limits
export const FILE_ROOT = 'tools.file.root';
export const FILE_MAX_BYTES = 'tools.file.max.bytes';
export const FILE_HIDDEN = 'tools.file.hidden';
export const FILE_WRITE_EXTENSIONS = 'tools.file.write.extensions';
export const FILE_LINE_MAX_CHARS = 'tools.file.line.max.chars';
export const FILE_SEARCH_TIMEOUT_MS = 'tools.file.search.timeout.ms';
export const FILE_EXTRACT_MAX_CHARS = 'tools.file.extract.max.chars';
export const DEFAULT_FILE_MAX_BYTES = 256 * 1024;
export const DEFAULT_LINE_MAX_CHARS = 500;
export const DEFAULT_SEARCH_TIMEOUT_MS = 10000;
export const DEFAULT_EXTRACT_MAX_CHARS = 60000;
export const LIST_DEFAULT = 200;
export const LIST_CAP = 2000;
export const SEARCH_DEFAULT = 100;
export const SEARCH_CAP = 1000;
export const CONTEXT_CAP = 3;
// how many directory entries a list or a search looks at before it gives up - the tool's own bound
export const SCAN_LIMIT = 20000;
// the bound a walk runs with: the constant, until a test lowers it (setScanLimit)
let scanLimit = SCAN_LIMIT;
export const WRITE_MODES = ['create', 'overwrite', 'append'];
export const DOCUMENTS_EXTRA = 'npm install --save-dev mammoth pdfjs-dist';

// the web: the allowlist and its limits
export const WEB_ALLOW = 'tools.web.allow';
export const WEB_ALLOW_PRIVATE = 'tools.web.allow.private';
export const WEB_MAX_BYTES = 'tools.web.max.bytes';
export const WEB_TIMEOUT_MS = 'tools.web.timeout.ms';
export const WEB_CRAWL_MAX_PAGES = 'tools.web.crawl.max.pages';
export const WEB_CRAWL_DELAY_MS = 'tools.web.crawl.delay.ms';
export const WEB_PAGE_MAX_CHARS = 'tools.web.page.max.chars';
export const DEFAULT_WEB_MAX_BYTES = 1024 * 1024;
export const DEFAULT_WEB_TIMEOUT_MS = 10000;
export const MIN_WEB_TIMEOUT_MS = 100;
export const CRAWL_PAGES_DEFAULT = 10;
export const CRAWL_PAGES_CAP = 50;
export const CRAWL_DEPTH_DEFAULT = 2;
export const CRAWL_DEPTH_CAP = 5;
export const DEFAULT_CRAWL_DELAY_MS = 500;
export const DEFAULT_PAGE_MAX_CHARS = 20000;
// a crawl's whole text budget, under the loop's default result limit (llm.run.result.limit, 65536)
export const CRAWL_RESULT_MAX_CHARS = 60000;
// the budget a crawl runs with: the constant, until a test lowers it (setCrawlResultMaxChars)
let crawlResultMaxChars = CRAWL_RESULT_MAX_CHARS;
export const MAX_REDIRECTS = 5;
export const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
export const FETCH_MODES = ['text', 'markdown', 'raw'];

// the knowledge graph: one database over Bolt
export const GRAPH_URI = 'tools.graph.uri';
export const GRAPH_DATABASE = 'tools.graph.database';
export const GRAPH_USERNAME = 'tools.graph.username';
export const GRAPH_PASSWORD = 'tools.graph.password';
export const GRAPH_WRITE = 'tools.graph.write';
export const GRAPH_DELETE = 'tools.graph.delete';
export const GRAPH_MAX_ROWS = 'tools.graph.max.rows';
export const GRAPH_TIMEOUT_MS = 'tools.graph.timeout.ms';
export const GRAPH_INGEST_MAX_NODES = 'tools.graph.ingest.max.nodes';
export const GRAPH_EXTRA = 'npm install --save-dev neo4j-driver';
export const ROWS_DEFAULT = 200;
export const ROWS_CAP = 2000;
export const DEFAULT_GRAPH_TIMEOUT_MS = 10000;
export const DEFAULT_INGEST_MAX_NODES = 500;
// a call may carry this many relationships per allowed node - the tool's own bound
export const INGEST_RELATIONSHIPS_PER_NODE = 4;
// every node graph.ingest writes carries this label beside its own, and one uniqueness constraint on
// its key gives the index that finds a node by key; a caller's label starts with a letter
// (IDENTIFIER), so it can never be this one
export const INGEST_LABEL = '_Ingested';
export const INGEST_CONSTRAINT = 'mercury_ingested_key';
const IDENTIFIER = /^[A-Za-z]\w{0,63}$/;
const PROPERTY_NAME = /^[A-Za-z_]\w{0,63}$/;
// the clauses a read-only query may not carry, and the ones the delete gate guards
const WRITE_CLAUSES = /\b(CREATE|MERGE|SET|DELETE|REMOVE|DROP|LOAD\s+CSV)\b/i;
const DELETE_CLAUSES = /\b(DELETE|DROP)\b/i;
// string literals, quoted identifiers and comments, blanked before a query is scanned for clauses -
// one expression, the alternatives in this order, written as its five parts
const CYPHER_LITERALS = new RegExp([
  /'(?:\\.|[^'\\])*'/, // a string in single quotes, with its escapes
  /"(?:\\.|[^"\\])*"/, // a string in double quotes
  /`[^`]*`/, // a quoted identifier
  /\/\/[^\n]*/, // a comment to the end of the line
  /\/\*[\s\S]*?\*\// // a block comment
].map((part) => part.source).join('|'), 'g');
export const KEY_MAX_CHARS = 512;
export const COUNTER_NAMES = ['nodes_created', 'nodes_deleted', 'relationships_created', 'relationships_deleted',
  'properties_set', 'labels_added', 'labels_removed', 'indexes_added', 'constraints_added'];
// the driver's camel-cased counters, by the contract's names
const DRIVER_COUNTERS = {
  nodes_created: 'nodesCreated', nodes_deleted: 'nodesDeleted', relationships_created: 'relationshipsCreated',
  relationships_deleted: 'relationshipsDeleted', properties_set: 'propertiesSet', labels_added: 'labelsAdded',
  labels_removed: 'labelsRemoved', indexes_added: 'indexesAdded', constraints_added: 'constraintsAdded'
};

// the clock
export const TIME_ENABLED = 'tools.time';

/** A configuration failure: the application must not start. */
export class ToolsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolsError';
  }
}

function isMap(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// the order Python's sorted() gives the same keys: an explicit comparator, so a locale never enters
function byCodeUnit(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

// --- the catalog rows - what an author copies onto the graph ---------------------------------
//
// The description is what the model reads; the input schema is the closed subset the loop
// validates against (every row refuses an unknown argument). No row sets `strict`: the graph's
// author adds it when the model in use constrains optional properties by grammar. The rows are
// the files under catalog/, byte for byte, which the Python twin carries too.

export const FILE_READ_ROW = {
  "name": "file_read",
  "description": "Read a UTF-8 text file from the agent's workspace. path is relative to the workspace root (for example notes/plan.md); an absolute path or one that leaves the workspace is refused. Returns the text, the file's size in bytes and whether the text was cut at max_bytes. A binary file is an error naming its type.",
  "input_schema": {
    "type": "object",
    "properties": {
      "path": {
        "type": "string",
        "description": "The file, relative to the workspace root."
      },
      "max_bytes": {
        "type": "integer",
        "minimum": 1,
        "description": "Read at most this many bytes (default and cap: the workspace's limit)."
      }
    },
    "required": [
      "path"
    ],
    "additionalProperties": false
  },
  "route": "file.read"
};

export const FILE_WRITE_ROW = {
  "name": "file_write",
  "description": "Write a UTF-8 text file in the agent's workspace. path is relative to the workspace root; missing parent folders are created. mode is create (the default; it refuses a file that exists), overwrite (replace the file) or append (add to its end). Returns the path, the bytes written and the mode.",
  "input_schema": {
    "type": "object",
    "properties": {
      "path": {
        "type": "string",
        "description": "The file, relative to the workspace root."
      },
      "content": {
        "type": "string",
        "description": "The text to write."
      },
      "mode": {
        "type": "string",
        "enum": [
          "create",
          "overwrite",
          "append"
        ],
        "default": "create",
        "description": "create refuses an existing file; overwrite replaces it; append extends it."
      }
    },
    "required": [
      "path",
      "content"
    ],
    "additionalProperties": false
  },
  "route": "file.write",
  "write": true
};

export const FILE_LIST_ROW = {
  "name": "file_list",
  "description": "List the files and folders of a workspace directory. path is a folder relative to the workspace root (default: the root); glob filters by pattern, recursively with ** (for example **/*.md). Each entry has its path, type (file or directory), size in bytes and modification time. Hidden entries are not listed. The list is cut at max_entries.",
  "input_schema": {
    "type": "object",
    "properties": {
      "path": {
        "type": "string",
        "default": ".",
        "description": "The folder, relative to the workspace root."
      },
      "glob": {
        "type": "string",
        "description": "A pattern such as *.md or **/*.py; without it, the folder's direct entries."
      },
      "max_entries": {
        "type": "integer",
        "minimum": 1,
        "maximum": 2000,
        "default": 200,
        "description": "At most this many entries."
      }
    },
    "required": [],
    "additionalProperties": false
  },
  "route": "file.list"
};

export const FILE_SEARCH_ROW = {
  "name": "file_search",
  "description": "Search the text files of the workspace for a literal (the default) or a regular expression (regex: true), case-insensitive unless case_sensitive is true. path narrows the search to a folder, glob to matching files (for example **/*.py); context adds up to 3 lines before and after each match. Returns the matching lines with their file and line number, how many files were searched and whether the result was cut at max_results. Binary files are skipped.",
  "input_schema": {
    "type": "object",
    "properties": {
      "pattern": {
        "type": "string",
        "description": "The text to find, or a regular expression with regex: true."
      },
      "regex": {
        "type": "boolean",
        "default": false,
        "description": "Treat pattern as a regular expression."
      },
      "path": {
        "type": "string",
        "default": ".",
        "description": "The folder to search, relative to the root."
      },
      "glob": {
        "type": "string",
        "default": "**/*",
        "description": "The files to search, as a pattern."
      },
      "case_sensitive": {
        "type": "boolean",
        "default": false
      },
      "context": {
        "type": "integer",
        "minimum": 0,
        "maximum": 3,
        "default": 0,
        "description": "Lines of context before and after each match."
      },
      "max_results": {
        "type": "integer",
        "minimum": 1,
        "maximum": 1000,
        "default": 100,
        "description": "At most this many matches."
      }
    },
    "required": [
      "pattern"
    ],
    "additionalProperties": false
  },
  "route": "file.search"
};

export const FILE_EXTRACT_ROW = {
  "name": "file_extract",
  "description": "Extract the text of a PDF or Word document in the agent's workspace (an HTML or plain text file works too), with a marker before each page (--- page N ---). path is relative to the workspace root; pages selects a range such as 1-3,7 (default: all pages); the text is cut at max_chars. Returns the path, the document type, the number of pages the document has and the text. Use file_read for a plain text file.",
  "input_schema": {
    "type": "object",
    "properties": {
      "path": {
        "type": "string",
        "description": "The document, relative to the workspace root."
      },
      "pages": {
        "type": "string",
        "description": "The pages to extract, 1-based, such as 1-3,7; default: all."
      },
      "max_chars": {
        "type": "integer",
        "minimum": 100,
        "description": "Return at most this many characters (default and cap: the workspace's limit)."
      }
    },
    "required": [
      "path"
    ],
    "additionalProperties": false
  },
  "route": "file.extract"
};

export const WEB_FETCH_ROW = {
  "name": "web_fetch",
  "description": "Fetch one web page or text resource from a site this agent may reach and return its readable text. HTML is reduced to its text with scripts, styles and navigation dropped; as: markdown keeps headings, lists and links as Markdown; as: raw returns the body as received when it is text. A URL outside the allowed sites is an error naming the rule. Returns the final URL, the HTTP status, the content type, the title, the text, the size in bytes and whether the text was cut.",
  "input_schema": {
    "type": "object",
    "properties": {
      "url": {
        "type": "string",
        "description": "The https URL to fetch."
      },
      "as": {
        "type": "string",
        "enum": [
          "text",
          "markdown",
          "raw"
        ],
        "default": "text",
        "description": "text: readable text; markdown: text with headings, lists and links; raw: the body."
      }
    },
    "required": [
      "url"
    ],
    "additionalProperties": false
  },
  "route": "web.fetch"
};

export const WEB_CRAWL_ROW = {
  "name": "web_crawl",
  "description": "Read a documentation section or a small site: fetch the start page and follow its links on the same site, breadth-first, up to max_pages pages and max_depth links deep, honouring robots.txt. include keeps the crawl under a path prefix (for example /docs/guides/). Returns each page's URL, title and readable text, how many pages were fetched and whether the result was cut; when it was cut, ask again from a narrower start page or with include.",
  "input_schema": {
    "type": "object",
    "properties": {
      "url": {
        "type": "string",
        "description": "The start page."
      },
      "max_pages": {
        "type": "integer",
        "minimum": 1,
        "maximum": 50,
        "default": 10,
        "description": "At most this many pages."
      },
      "max_depth": {
        "type": "integer",
        "minimum": 0,
        "maximum": 5,
        "default": 2,
        "description": "How many links deep to follow from the start page."
      },
      "include": {
        "type": "string",
        "description": "A path prefix the followed links must start with."
      }
    },
    "required": [
      "url"
    ],
    "additionalProperties": false
  },
  "route": "web.crawl"
};

export const GRAPH_SCHEMA_ROW = {
  "name": "graph_schema",
  "description": "The schema of the agent's knowledge graph: every node label with its count and its property names and types, and every relationship type with its count and the labels it connects. Read it before writing a query or an ingest, so labels, types and property names match what the graph holds.",
  "input_schema": {
    "type": "object",
    "properties": {},
    "required": [],
    "additionalProperties": false
  },
  "route": "graph.schema"
};

export const GRAPH_QUERY_ROW = {
  "name": "graph_query",
  "description": "Run a read-only openCypher query against the agent's knowledge graph and return its rows. Pass values as parameters ($name in the query, the value under that name in parameters) instead of writing them into the query. A node comes back as {id, labels, properties}, a relationship as {id, type, start, end, properties}, a path as a list of them. Rows are capped: narrow the query with WHERE and LIMIT when the result was cut. A query that writes (CREATE, MERGE, SET, DELETE, REMOVE, DROP, LOAD CSV) is refused - use graph_write or graph_ingest. To find a node by its key, match it through the label every ingested node carries, which holds the index: MATCH (n:_Ingested {key: $key}).",
  "input_schema": {
    "type": "object",
    "properties": {
      "query": {
        "type": "string",
        "description": "The openCypher query, read-only, with $parameters."
      },
      "parameters": {
        "type": "object",
        "description": "The values the query's $parameters take."
      }
    },
    "required": [
      "query"
    ],
    "additionalProperties": false
  },
  "route": "graph.query"
};

export const GRAPH_WRITE_ROW = {
  "name": "graph_write",
  "description": "Run an openCypher statement that changes the agent's knowledge graph - an index or a constraint, a corrected property, a relationship between existing nodes - and return the counters of what changed. Pass every value as a parameter. DELETE and DROP are refused unless the deployment allows deletion. To load extracted entities and relations, prefer graph_ingest, which merges them idempotently.",
  "input_schema": {
    "type": "object",
    "properties": {
      "query": {
        "type": "string",
        "description": "The openCypher statement, with $parameters."
      },
      "parameters": {
        "type": "object",
        "description": "The values the statement's $parameters take."
      }
    },
    "required": [
      "query"
    ],
    "additionalProperties": false
  },
  "route": "graph.write",
  "write": true
};

export const GRAPH_INGEST_ROW = {
  "name": "graph_ingest",
  "description": "Load what you extracted from a document into the agent's knowledge graph, idempotently. Each node is merged on its key - unique across the graph, the label in lower case as its prefix (clause:12, party:supplier-a) - with its label and properties; each relationship is merged between two keys that exist (in this call or already in the graph) with its type and properties. Labels and types are identifiers (letters, digits and underscore, starting with a letter); property values are scalars or lists of scalars. Give source (the document's path or URL) so an answer can cite it. Running the same ingest twice changes nothing. A key names one node: the same key under another label is refused.",
  "input_schema": {
    "type": "object",
    "properties": {
      "nodes": {
        "type": "array",
        "description": "The entities: a key, a label and properties each.",
        "items": {
          "type": "object",
          "properties": {
            "key": {
              "type": "string",
              "description": "Unique across the graph, prefixed with the label."
            },
            "label": {
              "type": "string",
              "description": "The node's label, an identifier."
            },
            "properties": {
              "type": "object",
              "description": "Scalar or list-of-scalar values by name."
            }
          },
          "required": [
            "key",
            "label"
          ],
          "additionalProperties": false
        }
      },
      "relationships": {
        "type": "array",
        "description": "The relations: from a key to a key, with a type and properties.",
        "items": {
          "type": "object",
          "properties": {
            "from": {
              "type": "string",
              "description": "The key of the start node."
            },
            "to": {
              "type": "string",
              "description": "The key of the end node."
            },
            "type": {
              "type": "string",
              "description": "The relationship type, an identifier."
            },
            "properties": {
              "type": "object",
              "description": "Scalar or list-of-scalar values by name."
            }
          },
          "required": [
            "from",
            "to",
            "type"
          ],
          "additionalProperties": false
        }
      },
      "source": {
        "type": "string",
        "description": "The document the facts come from - its path or URL."
      }
    },
    "required": [],
    "additionalProperties": false
  },
  "route": "graph.ingest",
  "write": true
};

export const TIME_NOW_ROW = {
  "name": "time_now",
  "description": "The current date and time. timezone is an IANA name (for example Europe/Berlin; default UTC). Returns the UTC time, the local time in that zone, its offset, the weekday and the epoch in milliseconds. Use it before reasoning about today, deadlines or periods.",
  "input_schema": {
    "type": "object",
    "properties": {
      "timezone": {
        "type": "string",
        "default": "UTC",
        "description": "An IANA time zone name."
      }
    },
    "required": [],
    "additionalProperties": false
  },
  "route": "time.now"
};

export const ROWS = [FILE_READ_ROW, FILE_WRITE_ROW, FILE_LIST_ROW, FILE_SEARCH_ROW, FILE_EXTRACT_ROW, WEB_FETCH_ROW,
  WEB_CRAWL_ROW, GRAPH_SCHEMA_ROW, GRAPH_QUERY_ROW, GRAPH_WRITE_ROW, GRAPH_INGEST_ROW, TIME_NOW_ROW];
export const ROW_BY_ROUTE = new Map(ROWS.map((row) => [row.route, row]));
const HERE = dirname(fileURLToPath(import.meta.url));
export const CATALOG_DIR = join(HERE, 'catalog');

/** A row as its catalog file carries it: two-space indent, Unicode kept, one trailing newline. */
export function rowJson(row) {
  return JSON.stringify(row, null, 2) + '\n';
}

// --- configuration helpers ---------------------------------------------------------------------

// a text without the white space both packs take for it, at its start and at its end - read from
// the ends, so a text of any length costs its length once
function trimBlanks(text) {
  let start = 0;
  let end = text.length;
  while (start < end && BLANKS.includes(text[start])) start++;
  while (end > start && BLANKS.includes(text[end - 1])) end--;
  return text.slice(start, end);
}

/** The whole number a run of ASCII digits spells, or undefined above MAX_WHOLE. */
function whole(digits) {
  const number = Number(digits);
  return Number.isSafeInteger(number) ? number : undefined;
}

/**
 * The whole number a value is: a number with a whole value - which is all this pack sees of a float
 * such as 5.0 - or a text of ASCII digits with white space around them at most. Undefined for
 * anything else: a boolean, a fraction, a sign, an exponent, a digit of another script, a number
 * beyond MAX_WHOLE.
 */
function wholeNumber(value) {
  if (typeof value === 'string') {
    const text = trimBlanks(value);
    return DIGITS.test(text) ? whole(text) : undefined;
  }
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

function setting(key, defaultValue = undefined) {
  const value = appConfig().get(key, defaultValue);
  if (value === undefined || value === null || (typeof value === 'string' && !trimBlanks(value))) {
    return defaultValue;
  }
  return value;
}

/**
 * A setting that is a whole number, inside its bounds: under the floor or over the most it stops the
 * boot by name, over the tool's cap it is lowered to the cap with a warning.
 */
function intSetting(key, defaultValue, { floor = 1, cap = undefined, most = MAX_WHOLE, log = defaultLog } = {}) {
  const value = wholeNumber(setting(key, defaultValue));
  if (value === undefined) {
    throw new ToolsError(`${key} must be an integer`);
  }
  if (value < floor) {
    throw new ToolsError(`${key} must be at least ${floor}`);
  }
  if (value > most) {
    throw new ToolsError(`${key} must be at most ${most}`);
  }
  if (cap !== undefined && value > cap) {
    log.warn(`${key}=${value} is over the tool's cap ${cap} - a deployment lowers a limit, never raises it; using ${cap}`);
    return cap;
  }
  return value;
}

/**
 * A setting that is a switch: true or false, the boolean or the text in any letter case. Any other
 * value stops the boot by name - it is never read as on or as off.
 */
function boolSetting(key, defaultValue) {
  const raw = setting(key, defaultValue);
  if (typeof raw === 'boolean') return raw;
  const text = typeof raw === 'string' ? trimBlanks(raw).toLowerCase() : '';
  if (text !== 'true' && text !== 'false') {
    throw new ToolsError(`${key} must be true or false`);
  }
  return text === 'true';
}

function listSetting(key) {
  const raw = setting(key);
  if (raw === undefined) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  return items.map((item) => trimBlanks(String(item))).filter(Boolean);
}

// --- argument helpers - a tool's body is a map of the row's properties ------------------------

function argumentsOf(body, row) {
  if (body === undefined || body === null) return {};
  if (!isMap(body)) {
    throw new AppException(400, `The arguments of ${row.name} must be a map`);
  }
  const known = Object.keys(row.input_schema.properties);
  const unknown = Object.keys(body).filter((key) => !known.includes(key)).sort(byCodeUnit);
  if (unknown.length) {
    throw new AppException(400, `${row.name} does not take ${unknown.join(', ')} - its arguments are ${known.join(', ')}`);
  }
  return body;
}

function stringArg(args, name, { defaultValue = undefined } = {}) {
  const value = args[name];
  if (value === undefined || value === null) {
    if (defaultValue === undefined) {
      throw new AppException(400, `${name} is required`);
    }
    return defaultValue;
  }
  if (typeof value !== 'string') {
    throw new AppException(400, `${name} must be a string`);
  }
  return value;
}

function integerArg(args, name, { defaultValue, floor, cap }) {
  const value = args[name];
  if (value === undefined || value === null) return Math.min(defaultValue, cap);
  // the row says integer: a number with a whole value, never a text of digits
  if (typeof value !== 'number' || wholeNumber(value) === undefined) {
    throw new AppException(400, `${name} must be an integer`);
  }
  if (value < floor) {
    throw new AppException(400, `${name} must be at least ${floor}`);
  }
  return Math.min(value, cap);
}

function flagArg(args, name, { defaultValue }) {
  const value = args[name];
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== 'boolean') {
    throw new AppException(400, `${name} must be true or false`);
  }
  return value;
}

function choiceArg(args, name, choices, { defaultValue }) {
  const value = stringArg(args, name, { defaultValue });
  if (!choices.includes(value)) {
    throw new AppException(400, `${name} must be one of ${choices.join(', ')}`);
  }
  return value;
}

// --- files, inside one workspace ----------------------------------------------------------------

/**
 * The file tools' sandbox from the configuration - undefined when tools.file.root is not set, so
 * the file tools do not register; a root that is not a directory stops the boot.
 */
export async function loadFileSandbox({ log = defaultLog } = {}) {
  const rootSetting = setting(FILE_ROOT);
  if (rootSetting === undefined) return undefined;
  let root = String(rootSetting);
  if (root.startsWith('~/')) root = join(process.env.HOME ?? '', root.slice(2));
  let info;
  try {
    info = await stat(root);
  } catch {
    info = undefined;
  }
  if (!info?.isDirectory()) {
    throw new ToolsError(`${FILE_ROOT} is not a directory - ${root}`);
  }
  const extensions = listSetting(FILE_WRITE_EXTENSIONS).map((ext) => (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`));
  return {
    root: await realpath(root),
    maxBytes: intSetting(FILE_MAX_BYTES, DEFAULT_FILE_MAX_BYTES, { log }),
    hidden: boolSetting(FILE_HIDDEN, false),
    writeExtensions: extensions,
    lineMaxChars: intSetting(FILE_LINE_MAX_CHARS, DEFAULT_LINE_MAX_CHARS, { floor: 20, log }),
    extractMaxChars: intSetting(FILE_EXTRACT_MAX_CHARS, DEFAULT_EXTRACT_MAX_CHARS, { floor: 100, log }),
    searchTimeoutMs: intSetting(FILE_SEARCH_TIMEOUT_MS, DEFAULT_SEARCH_TIMEOUT_MS, { floor: MIN_WEB_TIMEOUT_MS, most: MAX_TIMER_MS, log })
  };
}

const DRIVE = /^[A-Za-z]:/;
const MAGIC = [
  ['%PDF', 'a PDF document'],
  ['\x89PNG', 'a PNG image'],
  ['\xff\xd8\xff', 'a JPEG image'],
  ['GIF8', 'a GIF image'],
  ['PK\x03\x04', 'a ZIP archive or an Office document'],
  ['\x1f\x8b', 'a gzip archive'],
  ['\x7fELF', 'an executable']
];

function isAbsolutePath(text) {
  return isAbsolute(text) || posix.isAbsolute(text) || text.startsWith('/') || text.startsWith('\\') || DRIVE.test(text);
}

function isHidden(relativePath) {
  return relativePath.split('/').some((part) => part.startsWith('.') && part !== '.' && part !== '..');
}

/**
 * What a file that is not text looks like, from its first bytes: a known format by its magic
 * number, else `binary` when it carries a NUL byte; undefined for text.
 */
export function binaryKind(head) {
  const latin = Buffer.from(head).toString('latin1');
  for (const [magic, kind] of MAGIC) {
    if (latin.startsWith(magic)) return kind;
  }
  return head.includes(0) ? 'binary' : undefined;
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/** The bytes as UTF-8, or undefined when they are not; a cut that split a character is forgiven at the tail. */
export function decodeUtf8(data, { truncated }) {
  try {
    return STRICT_UTF8.decode(data);
  } catch {
    if (!truncated) return undefined;
  }
  for (let trim = 1; trim <= 3; trim++) {
    try {
      return STRICT_UTF8.decode(data.subarray(0, data.length - trim));
    } catch {
      // try a shorter tail
    }
  }
  return undefined;
}

/** The real path of a file that may not exist yet: its deepest existing ancestor resolved, the rest appended. */
async function realpathLenient(path) {
  const missing = [];
  let current = path;
  for (;;) {
    try {
      const real = await realpath(current);
      return missing.length ? join(real, ...missing.toReversed()) : real;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      const parent = dirname(current);
      if (parent === current) throw e;
      missing.push(current.slice(parent.length).replace(/^[\\/]/, ''));
      current = parent;
    }
  }
}

function modifiedOf(info) {
  return new Date(info.mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// what a list calls an entry: a directory, a file, or anything else the workspace holds
function entryType(info) {
  if (info.isDirectory()) return 'directory';
  return info.isFile() ? 'file' : 'other';
}

/**
 * Whether a pattern holds a subject from end to end: an item of the pattern holds one item of the subject,
 * and the star any run of them. A mismatch goes back to the last star only, which then takes one item more,
 * so the time is bounded by the two lengths multiplied - however many stars the pattern has.
 */
function matchRun(pattern, subject, star, holds) {
  let at = 0;
  let taken = 0;
  let starAt = -1;
  let starTaken = -1;
  while (taken < subject.length) {
    if (at < pattern.length && pattern[at] === star) {
      starAt = at + 1;
      starTaken = taken;
      at += 1;
    } else if (at < pattern.length && holds(pattern[at], subject[taken])) {
      at += 1;
      taken += 1;
    } else if (starAt >= 0) {
      starTaken += 1;
      at = starAt;
      taken = starTaken;
    } else {
      return false;
    }
  }
  while (at < pattern.length && pattern[at] === star) at += 1;
  return at === pattern.length;
}

// whether one item of a name's pattern holds a character: `?` any, a class by its ranges, a character itself
function holdsChar(item, char) {
  if (typeof item === 'string') return item === '?' || item === char;
  const code = char.codePointAt(0);
  return item.members.some(([low, high]) => low <= code && code <= high) !== item.negated;
}

/** Whether the items of one segment hold one name - a file's, a folder's or a host's - character by character. */
function matchName(items, name) {
  return matchRun(items, Array.from(name), '*', holdsChar);
}

/**
 * The members of a glob's class as ranges of code points, a single character as a range of one; a range
 * written backwards holds nothing.
 */
function classMembers(chars) {
  const members = [];
  let index = 0;
  while (index < chars.length) {
    const ranged = chars[index + 1] === '-' && index + 2 < chars.length;
    const low = chars[index].codePointAt(0);
    const high = chars[ranged ? index + 2 : index].codePointAt(0);
    index += ranged ? 3 : 1;
    if (low <= high) members.push([low, high]);
  }
  return members;
}

/**
 * The `[...]` of a glob that starts at an index of a segment's characters, as an item, with the index of
 * its `]`; a `[` that never closes is itself, and ends where it stands. A `!` first negates the class and
 * a `]` first is a member of it.
 */
function globClass(chars, at) {
  const negated = chars[at + 1] === '!';
  const start = negated ? at + 2 : at + 1;
  const close = chars.indexOf(']', start + 1);
  if (close < 0) return ['[', at];
  return [{ negated, members: classMembers(chars.slice(start, close)) }, close];
}

/**
 * One segment of a glob - or a host pattern - as the items a name is matched against: `*` any run of
 * characters, `?` one character, `[...]` a class, anything else itself.
 */
function globSegment(segment) {
  const chars = Array.from(segment);
  const items = [];
  let index = 0;
  while (index < chars.length) {
    const char = chars[index];
    if (char === '[') {
      const [item, last] = globClass(chars, index);
      items.push(item);
      index = last;
    } else if (char !== '*' || items.at(-1) !== '*') {
      // a run of stars is one
      items.push(char);
    }
    index++;
  }
  return items;
}

/** The segments of a glob, compiled: `**` stays as it is, a run of them as one, and any other segment becomes its items. */
function globSegments(parts) {
  const segments = [];
  for (const part of parts) {
    if (part !== '**') segments.push(globSegment(part));
    else if (segments.at(-1) !== '**') segments.push(part);
  }
  return segments;
}

/**
 * A glob pattern - `*` within a name, `?` one character, `[...]` a class, `**` any number of folders and, at
 * the end of the pattern, everything beneath; a slash at the end for folders only - compiled to a matcher over
 * slash-separated relative paths, with the depth the walk needs (undefined for a recursive pattern). The
 * grammar is this function's, the same in the Python twin, so the entries never depend on a runtime's own
 * glob, and the match is made item by item, never by an expression that could try a pattern of many stars in
 * every way.
 */
export function compileGlob(pattern) {
  if (pattern.startsWith('/') || pattern.startsWith('\\') || DRIVE.test(pattern) || !pattern.trim()) {
    throw new AppException(400, 'glob is not a valid pattern (a pattern is relative to path)');
  }
  const parts = pattern.split('/').filter((part) => part && part !== '.');
  if (parts.includes('..')) {
    throw new AppException(400, 'glob is not a valid pattern (no .. in a pattern)');
  }
  if (!parts.length) {
    throw new AppException(400, 'glob is not a valid pattern (it names no entry)');
  }
  const segments = globSegments(parts);
  const recursive = segments.includes('**');
  // how many segments stand before the first **, and how deep the walk goes
  const lead = recursive ? segments.indexOf('**') : segments.length;
  const depth = recursive ? undefined : segments.length;
  return {
    test: (relativePath) => matchRun(segments, relativePath.split('/'), '**', matchName),
    // Whether the walk goes into a folder it found at a level, counted from 1: only where the pattern can
    // still match something beneath it. Above the first ** the folder's name must match the segment at its
    // level, and a segment must be left for what it holds; beneath the first ** every folder is entered.
    enters: (name, level) => (level > lead ? recursive : level !== depth && matchName(segments[level - 1], name)),
    depth,
    foldersOnly: pattern.endsWith('/')
  };
}

/**
 * One entry of a walk, in the directory the walk is at: it joins `found` when the glob matches it,
 * and the queue when it is a directory the glob reaches into.
 */
function scanEntry(entry, { dir, relativeDir, level }, matcher, found, queue) {
  const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
  if (matcher.test(relativePath)) found.push(join(dir, entry.name));
  if (entry.isDirectory() && !entry.isSymbolicLink() && matcher.enters(entry.name, level)) {
    queue.push({ dir: join(dir, entry.name), relativeDir: relativePath, level: level + 1 });
  }
}

/**
 * Every entry under a directory that matches a compiled glob, as absolute paths, and whether the walk
 * was cut: it looks at the scan limit's entries at most, whether they match or not. A symbolic link is
 * an entry, never descended into.
 */
async function globWalk(base, matcher) {
  const found = [];
  let looked = 0;
  const queue = [{ dir: base, relativeDir: '', level: 1 }];
  while (queue.length) {
    const here = queue.shift();
    for await (const entry of entriesOf(here.dir)) { // NOSONAR - sequential: a folder is read as far as the walk goes, after the one before it
      if (looked >= scanLimit) return { found, bounded: true };
      looked += 1;
      scanEntry(entry, here, matcher, found, queue);
    }
  }
  return { found, bounded: false };
}

/**
 * The entries of a directory of a walk, one at a time, and none for one that cannot be read. The
 * directory is read as far as the walk asks, never as a whole, and closed when the walk leaves it.
 */
async function* entriesOf(dir) {
  try {
    yield* await opendir(dir);
  } catch {
    // a directory that cannot be read has no entries for the walk
  }
}

/** The direct entries of a directory, as absolute paths, the scan limit's at most, and whether one was left. */
async function listing(base) {
  const found = [];
  for await (const entry of await opendir(base)) {
    if (found.length >= scanLimit) return { found, bounded: true };
    found.push(join(base, entry.name));
  }
  return { found, bounded: false };
}

// What the worker thread of a search by regular expression runs. It compiles the expression it is
// given and says whether it could; then it answers each block of lines - the lines, and how many
// matches are wanted at most - with the numbers of the lines that match. The engine compiles an
// expression when it first runs it, so the one run on an empty text finds out an expression it
// cannot compile, and a later one finds out what only a longer text shows.
const SEARCH_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
let matcher;
try {
  matcher = new RegExp(workerData.pattern, workerData.flags);
  matcher.test('');
  parentPort.postMessage({});
} catch (e) {
  parentPort.postMessage({ invalid: e.message });
}
parentPort.on('message', ({ lines, most }) => {
  const hits = [];
  try {
    for (let number = 0; number < lines.length && hits.length < most; number++) {
      if (matcher.test(lines[number])) hits.push(number);
    }
    parentPort.postMessage({ hits });
  } catch (e) {
    parentPort.postMessage({ invalid: e.message });
  }
});
`;

// A literal of more units than this is looked for by the tools' own matcher. The engine's search
// may compare a literal with a line at every place of the line, as far as the literal goes: for a
// literal this short that is a bounded number of comparisons a place, for a longer one it is not.
const LONG_LITERAL = 64;

/** A text as its UTF-16 units, the form in which a literal is a part of a line. */
function unitsOf(text) {
  const units = new Uint16Array(text.length);
  Buffer.from(units.buffer).write(text, 'utf16le');
  return units;
}

/** For each place in a literal, how many units before it repeat the literal's start (Knuth, Morris and Pratt). */
function repeatsOf(needle) {
  const repeats = new Int32Array(needle.length);
  let matched = 0;
  for (let at = 1; at < needle.length; at++) {
    while (matched > 0 && needle[at] !== needle[matched]) matched = repeats[matched - 1];
    if (needle[at] === needle[matched]) matched += 1;
    repeats[at] = matched;
  }
  return repeats;
}

/** Whether a line holds a long literal: a unit of the line is never looked at again once it is passed. */
function holdsLong(line, needle, repeats) {
  if (line.length < needle.length) return false;
  let matched = 0;
  for (const unit of unitsOf(line)) {
    while (matched > 0 && unit !== needle[matched]) matched = repeats[matched - 1];
    if (unit === needle[matched]) matched += 1;
    if (matched === needle.length) return true;
  }
  return false;
}

/** What says whether a line holds a literal, in a time bounded by the line's length. */
function holderOf(needle) {
  if (needle.length <= LONG_LITERAL) return (line) => line.includes(needle);
  const units = unitsOf(needle);
  const repeats = repeatsOf(units);
  return (line) => holdsLong(line, units, repeats);
}

/**
 * A search for a literal, made in the host: a line holds the literal when the literal is a part of
 * it - of its lower-case form, for a search that ignores case. That takes a time bounded by the
 * line's length, whatever the literal, so a literal needs no worker.
 */
function literalSearch(pattern, { caseSensitive }) {
  const holds = holderOf(caseSensitive ? pattern : pattern.toLowerCase());
  const hits = (lines, most) => {
    const found = [];
    for (let number = 0; number < lines.length && found.length < most; number++) {
      if (holds(caseSensitive ? lines[number] : lines[number].toLowerCase())) found.push(number);
    }
    return found;
  };
  return { hits, close: () => undefined };
}

/**
 * A search by regular expression, made in a worker thread: the host never compiles or runs the
 * model's expression, so it stays responsive whatever the expression does. The worker is ended at
 * the bound, counted from the start of the search, and at the end of the search at the latest -
 * nothing is left running after it.
 */
async function expressionSearch(pattern, { caseSensitive, timeoutMs }) {
  const worker = new Worker(SEARCH_WORKER, { eval: true, workerData: { pattern, flags: caseSensitive ? '' : 'i' } });
  let waiting;
  let gone;
  // the worker is gone, at the bound or of itself: the answer that is awaited fails, and every later one
  const end = (failure) => {
    gone ??= failure;
    waiting?.reject(gone);
  };
  const early = () => new AppException(500, 'the search by regular expression ended before it answered');
  worker.on('message', (answer) => waiting?.resolve(answer));
  worker.on('error', () => end(early()));
  worker.on('exit', () => end(early()));
  const timer = setTimeout(() => {
    end(new AppException(408, `the search did not finish within ${timeoutMs} ms (${FILE_SEARCH_TIMEOUT_MS}) - `
      + 'a simpler regular expression, or a narrower path or glob, finishes sooner'));
    worker.terminate();
  }, timeoutMs);
  /** One request to the worker - none for what it says of itself when it starts - and its answer. */
  const ask = async (request) => {
    const answer = await new Promise((resolve, reject) => {
      waiting = { resolve, reject };
      if (gone) reject(gone);
      else if (request) worker.postMessage(request);
    });
    if (answer.invalid !== undefined) {
      throw new AppException(400, `pattern is not a valid regular expression (${answer.invalid})`);
    }
    return answer;
  };
  /** End the worker at once, whether it has finished or not, and wait until it is gone. */
  const close = async () => {
    clearTimeout(timer);
    await worker.terminate();
  };
  try {
    await ask();
  } catch (e) {
    await close();
    throw e;
  }
  return { hits: async (lines, most) => (lines.length ? (await ask({ lines, most })).hits : []), close };
}

/** What finds the lines a pattern is in: a literal in the host, a regular expression in a worker that can be ended. */
function lineSearch(pattern, { regex, caseSensitive, timeoutMs }) {
  return regex ? expressionSearch(pattern, { caseSensitive, timeoutMs }) : literalSearch(pattern, { caseSensitive });
}

// the lines of a text file, without a byte-order mark at its start - the decoder drops it; the
// newline that ends the file starts no line
function linesOf(data) {
  const lines = new TextDecoder('utf-8').decode(data).split(/\r?\n/);
  if (lines.length && lines.at(-1) === '') lines.pop();
  return lines;
}

// the lines of a file when it can be read and its first bytes are text; undefined for a file a search skips
async function textLines(path) {
  let data;
  try {
    data = await readFile(path);
  } catch {
    return undefined;
  }
  return binaryKind(data.subarray(0, 8192)) === undefined ? linesOf(data) : undefined;
}

/**
 * The lines of one file that match - the ones the hits number, from 0 - added to the matches with the
 * lines around them, each cut to the width. True when a match was left out because the result is full.
 */
function matchLines(lines, hits, shown, matches, { context, width, maxResults }) {
  for (const index of hits) {
    if (matches.length >= maxResults) return true;
    matches.push({
      path: shown,
      line: index + 1,
      text: lines[index].slice(0, width),
      before: lines.slice(Math.max(0, index - context), index).map((t) => t.slice(0, width)),
      after: lines.slice(index + 1, index + 1 + context).map((t) => t.slice(0, width))
    });
  }
  return false;
}

/** The four file tools (five with the documents libraries) over one workspace; every path goes through resolvePath first. */
export function createFileTools(sandbox, { log = defaultLog, documents = undefined } = {}) {
  const root = sandbox.root;

  function insideRoot(resolved) {
    return resolved === root || resolved.startsWith(root + sep);
  }

  /**
   * A path argument to the file it names inside the workspace, with symbolic links followed, and
   * its workspace-relative form; outside the root, hidden when hidden entries are off, or absolute,
   * it is refused by rule.
   */
  async function resolvePath(text, { what = 'path' } = {}) {
    const value = text.trim() || '.';
    if (isAbsolutePath(value)) {
      throw new AppException(400, `${what} must be relative to the workspace, not absolute`);
    }
    let resolved;
    try {
      resolved = await realpathLenient(resolve(root, value));
    } catch (e) {
      throw new AppException(400, `${what} cannot be resolved (${e.code ?? e.name})`);
    }
    if (!insideRoot(resolved)) {
      throw new AppException(400, `${what} is outside the workspace`);
    }
    const relativePath = resolved === root ? '.' : relative(root, resolved).split(sep).join('/');
    if (!sandbox.hidden && isHidden(relativePath)) {
      throw new AppException(400, `${what} names a hidden entry, which the workspace does not expose (${FILE_HIDDEN})`);
    }
    return { resolved, relativePath };
  }

  async function statOrUndefined(path) {
    try {
      return await stat(path);
    } catch {
      return undefined;
    }
  }

  /**
   * A walked entry as the workspace shows it - its relative path, its real path and what it is - or
   * undefined for one that is hidden, escapes the workspace, is gone, or is not of the kind that
   * counts.
   */
  async function exposedEntry(entry, { filesOnly, foldersOnly }) {
    const shown = relative(root, entry).split(sep).join('/');
    if (!shown || shown.startsWith('..')) return undefined;
    if (!sandbox.hidden && isHidden(shown)) return undefined;
    let resolved;
    try {
      resolved = await realpath(entry);
    } catch {
      return undefined;
    }
    if (!insideRoot(resolved)) return undefined;
    const info = await statOrUndefined(resolved);
    if (!info || (filesOnly && !info.isFile())) return undefined;
    if (foldersOnly && !info.isDirectory()) return undefined;
    return { shown, resolved, info };
  }

  /**
   * The entries under a directory, sorted by their workspace-relative path; hidden entries and
   * entries that escape the workspace are left out. `bounded` says the walk was cut at the scan
   * bound: it had looked at that many entries and there were more.
   */
  async function walk(base, pattern, { filesOnly }) {
    const found = [];
    const matcher = pattern ? compileGlob(pattern) : undefined;
    const foldersOnly = matcher?.foldersOnly ?? false;
    const { found: candidates, bounded } = await (matcher ? globWalk(base, matcher) : listing(base));
    for (const entry of candidates) {
      const exposed = await exposedEntry(entry, { filesOnly, foldersOnly }); // NOSONAR - sequential: one entry at a time, in the order the walk found them
      if (exposed) found.push(exposed);
    }
    found.sort((a, b) => byCodeUnit(a.shown, b.shown));
    return { found, bounded };
  }

  /**
   * The workspace-relative path of the file a path runs through where a folder must be, or undefined
   * when every folder above the path is one or is yet to be made.
   */
  async function fileAbove(resolved) {
    // from the path upward: the nearest entry that is there decides
    for (let parent = dirname(resolved); insideRoot(parent); parent = dirname(parent)) {
      const info = await statOrUndefined(parent);
      if (info) return info.isDirectory() ? undefined : relative(root, parent).split(sep).join('/');
    }
    return undefined;
  }

  async function read(_headers, body) {
    const args = argumentsOf(body, FILE_READ_ROW);
    const path = stringArg(args, 'path');
    const maxBytes = integerArg(args, 'max_bytes', { defaultValue: sandbox.maxBytes, floor: 1, cap: sandbox.maxBytes });
    const { resolved, relativePath } = await resolvePath(path);
    const info = await statOrUndefined(resolved);
    if (info?.isDirectory()) {
      throw new AppException(400, `${relativePath} is a directory - file_list lists it`);
    }
    if (!info?.isFile()) {
      throw new AppException(404, `file not found: ${relativePath}`);
    }
    const handle = await open(resolved, 'r');
    let data;
    try {
      const buffer = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0);
      data = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    const truncated = data.length > maxBytes;
    data = data.subarray(0, maxBytes);
    const kind = binaryKind(data.subarray(0, 8192));
    if (kind !== undefined) {
      throw new AppException(400, `${relativePath} is not a text file (${kind})`);
    }
    const text = decodeUtf8(data, { truncated });
    if (text === undefined) {
      throw new AppException(400, `${relativePath} is not UTF-8 text`);
    }
    log.info(`file.read 200 ${data.length} bytes${truncated ? ' (cut)' : ''}`);
    return { path: relativePath, bytes: info.size, text, truncated };
  }

  async function write(_headers, body) {
    const args = argumentsOf(body, FILE_WRITE_ROW);
    const path = stringArg(args, 'path');
    const content = stringArg(args, 'content');
    const mode = choiceArg(args, 'mode', WRITE_MODES, { defaultValue: 'create' });
    const { resolved, relativePath } = await resolvePath(path);
    const info = await statOrUndefined(resolved);
    if (relativePath === '.' || info?.isDirectory()) {
      throw new AppException(400, `${relativePath} is a directory - name a file`);
    }
    const allowed = sandbox.writeExtensions;
    if (allowed.length) {
      const suffix = posix.extname(relativePath).toLowerCase();
      if (!allowed.includes(suffix)) {
        throw new AppException(400, `${relativePath} does not end in ${allowed.join(', ')} (${FILE_WRITE_EXTENSIONS})`);
      }
    }
    const data = Buffer.from(content, 'utf8');
    if (data.length > sandbox.maxBytes) {
      throw new AppException(400, `content is ${data.length} bytes, over the workspace's limit of ${sandbox.maxBytes} (${FILE_MAX_BYTES})`);
    }
    if (mode === 'create' && info) {
      throw new AppException(409, `${relativePath} exists - mode overwrite replaces it, append extends it`);
    }
    const above = await fileAbove(resolved);
    if (above !== undefined) {
      throw new AppException(400, `${above} is not a directory`);
    }
    await mkdir(dirname(resolved), { recursive: true });
    try {
      await writeFile(resolved, data, { flag: { create: 'wx', overwrite: 'w', append: 'a' }[mode] });
    } catch (e) {
      if (e.code === 'EEXIST') {
        throw new AppException(409, `${relativePath} exists - mode overwrite replaces it, append extends it`);
      }
      throw e;
    }
    log.info(`file.write 200 ${data.length} bytes (${mode})`);
    return { path: relativePath, bytes: data.length, mode };
  }

  async function directoryOf(args, row) {
    const path = stringArg(args, 'path', { defaultValue: '.' });
    const { resolved, relativePath } = await resolvePath(path);
    const info = await statOrUndefined(resolved);
    if (!info?.isDirectory()) {
      throw new AppException(info ? 400 : 404, info ? `${relativePath} is not a directory` : `directory not found: ${relativePath}`);
    }
    return { base: resolved, relativePath, row };
  }

  async function list(_headers, body) {
    const args = argumentsOf(body, FILE_LIST_ROW);
    const pattern = args.glob;
    if (pattern !== undefined && pattern !== null && typeof pattern !== 'string') {
      throw new AppException(400, 'glob must be a string');
    }
    const maxEntries = integerArg(args, 'max_entries', { defaultValue: LIST_DEFAULT, floor: 1, cap: LIST_CAP });
    const { base } = await directoryOf(args, FILE_LIST_ROW);
    const { found, bounded } = await walk(base, pattern || undefined, { filesOnly: false });
    const entries = found.slice(0, maxEntries).map(({ shown, info }) => {
      const type = entryType(info);
      return { path: shown, type, bytes: type === 'file' ? info.size : 0, modified: modifiedOf(info) };
    });
    const truncated = bounded || found.length > maxEntries;
    log.info(`file.list 200 ${entries.length} entries${truncated ? ' (cut)' : ''}`);
    return { entries, truncated };
  }

  async function search(_headers, body) {
    const args = argumentsOf(body, FILE_SEARCH_ROW);
    const pattern = stringArg(args, 'pattern');
    const regex = flagArg(args, 'regex', { defaultValue: false });
    const fileGlob = stringArg(args, 'glob', { defaultValue: '**/*' });
    const caseSensitive = flagArg(args, 'case_sensitive', { defaultValue: false });
    const context = integerArg(args, 'context', { defaultValue: 0, floor: 0, cap: CONTEXT_CAP });
    const maxResults = integerArg(args, 'max_results', { defaultValue: SEARCH_DEFAULT, floor: 1, cap: SEARCH_CAP });
    if (!pattern) {
      throw new AppException(400, 'pattern must not be empty');
    }
    const lineSearcher = await lineSearch(pattern, { regex, caseSensitive, timeoutMs: sandbox.searchTimeoutMs });
    const limits = { context, width: sandbox.lineMaxChars, maxResults };
    const matches = [];
    let searched = 0;
    let truncated = false;
    try {
      const { base } = await directoryOf(args, FILE_SEARCH_ROW);
      const { found, bounded } = await walk(base, fileGlob, { filesOnly: true });
      truncated = bounded;
      for (const { shown, resolved } of found) {
        if (truncated && matches.length >= maxResults) break;
        const lines = await textLines(resolved);
        if (lines === undefined) continue;
        searched += 1;
        // one match more than the result has room for says that the result was cut
        const hits = await lineSearcher.hits(lines, maxResults - matches.length + 1);
        if (matchLines(lines, hits, shown, matches, limits)) truncated = true;
        if (truncated && matches.length >= maxResults) break;
      }
    } finally {
      await lineSearcher.close();
    }
    log.info(`file.search 200 ${matches.length} matches in ${searched} files${truncated ? ' (cut)' : ''}`);
    return { matches, files_searched: searched, truncated };
  }

  // -- file.extract: documents to text, behind the documents libraries

  async function extract(_headers, body) {
    const args = argumentsOf(body, FILE_EXTRACT_ROW);
    const path = stringArg(args, 'path');
    const pagesSpec = args.pages;
    if (pagesSpec !== undefined && pagesSpec !== null && typeof pagesSpec !== 'string') {
      throw new AppException(400, 'pages must be a string such as 1-3,7');
    }
    const limit = integerArg(args, 'max_chars', { defaultValue: sandbox.extractMaxChars, floor: 100, cap: sandbox.extractMaxChars });
    const { resolved, relativePath } = await resolvePath(path);
    const info = await statOrUndefined(resolved);
    if (info?.isDirectory()) {
      throw new AppException(400, `${relativePath} is a directory - name a document`);
    }
    if (!info?.isFile()) {
      throw new AppException(404, `file not found: ${relativePath}`);
    }
    const data = await readFile(resolved);
    const kind = documentKind(data, posix.extname(relativePath));
    if (kind === undefined) {
      throw new AppException(400, `${relativePath} is not a PDF, Word, HTML or text document (${binaryKind(data.subarray(0, 8192)) ?? 'unknown format'})`);
    }
    let pages;
    if (kind === 'pdf') {
      pages = await pdfPages(documents, data, relativePath);
    } else if (kind === 'docx') {
      pages = [await docxText(documents, data, relativePath)];
    } else if (kind === 'html') {
      pages = [htmlToText(new TextDecoder('utf-8').decode(data)).text];
    } else {
      const text = decodeUtf8(data, { truncated: false });
      if (text === undefined) {
        throw new AppException(400, `${relativePath} is not UTF-8 text`);
      }
      pages = [text];
    }
    const wanted = pageRange(pagesSpec, pages.length);
    const text = wanted.map((number) => `--- page ${number} ---\n${pages[number - 1].trim()}`).join('\n\n');
    const truncated = text.length > limit;
    log.info(`file.extract 200 ${kind}, ${wanted.length} of ${pages.length} pages, ${Math.min(text.length, limit)} chars${truncated ? ' (cut)' : ''}`);
    return { path: relativePath, type: kind, pages: pages.length, text: text.slice(0, limit), truncated };
  }

  return { sandbox, root, resolvePath, read, write, list, search, extract };
}

// --- documents to text ----------------------------------------------------------------------------

/** The documents libraries, when installed: { pdfjs, mammoth }, else undefined. */
export async function loadDocuments() {
  try {
    const [pdfjs, mammoth] = await Promise.all([import('pdfjs-dist/legacy/build/pdf.mjs'), import('mammoth')]);
    return { pdfjs, mammoth: mammoth.default ?? mammoth };
  } catch {
    return undefined;
  }
}

/** `pdf`, `docx`, `html` or `text` from the first bytes and the suffix; undefined for a format the tool does not read. */
export function documentKind(data, suffix) {
  const head = Buffer.from(data.subarray(0, 8192));
  if (head.subarray(0, 4).toString('latin1') === '%PDF') return 'pdf';
  if (head.subarray(0, 4).toString('latin1') === 'PK\x03\x04') {
    // a Word document is a ZIP whose central directory names word/document.xml
    return Buffer.from(data).includes('word/document.xml') ? 'docx' : undefined;
  }
  if (binaryKind(head) !== undefined) return undefined;
  const text = head.subarray(0, 2048).toString('utf8').trimStart().toLowerCase();
  if (['.html', '.htm', '.xhtml'].includes(suffix.toLowerCase()) || text.startsWith('<!doctype html') || text.startsWith('<html')) {
    return 'html';
  }
  return 'text';
}

// every page of a document, counted from 1
function everyPage(total) {
  return Array.from({ length: total }, (_, i) => i + 1);
}

/**
 * One part of a page selection, `7` or `1-3`, as its first and its last page. A page number is a
 * whole number as both packs read one, MAX_WHOLE at most.
 */
function pageSpan(part) {
  const match = /^(\d+)(?:-(\d+))?$/.exec(part);
  const start = match ? whole(match[1]) : undefined;
  const end = match?.[2] === undefined ? start : whole(match[2]);
  if (start === undefined || end === undefined) {
    throw new AppException(400, 'pages must be page numbers and ranges such as 1-3,7');
  }
  if (start < 1 || end < start) {
    throw new AppException(400, 'pages must be page numbers and ranges such as 1-3,7, counted from 1');
  }
  return [start, end];
}

/** `1-3,7` to the 1-based page numbers inside the document, in order and without repeats; an empty selection means every page. */
export function pageRange(spec, total) {
  if (total <= 0) return [];
  // no selection, or a blank one, is every page
  if (spec === undefined || spec === null) return everyPage(total);
  if (!trimBlanks(spec)) return everyPage(total);
  const wanted = [];
  for (const token of spec.split(',')) {
    const part = trimBlanks(token);
    if (!part) continue;
    const [start, end] = pageSpan(part);
    for (let number = start; number <= Math.min(end, total); number++) {
      if (!wanted.includes(number)) wanted.push(number);
    }
  }
  return wanted;
}

async function pdfPages(documents, data, relativePath) {
  if (!documents?.pdfjs) {
    throw new AppException(400, `${relativePath} is a PDF - ${DOCUMENTS_EXTRA}`);
  }
  let task;
  let document;
  try {
    task = documents.pdfjs.getDocument({
      data: new Uint8Array(data), useSystemFonts: true, disableFontFace: true, verbosity: 0, isEvalSupported: false
    });
    document = await task.promise;
  } catch (e) {
    if (e?.name === 'PasswordException') {
      throw new AppException(400, `${relativePath} is an encrypted PDF`);
    }
    throw new AppException(400, `${relativePath} could not be read as a PDF (${e?.name ?? 'error'})`);
  }
  try {
    const pages = [];
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number); // NOSONAR - sequential: one page at a time, the first failure stops
      const content = await page.getTextContent(); // NOSONAR - sequential: one page at a time, the first failure stops
      pages.push(content.items.map((item) => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join(''));
    }
    return pages;
  } catch (e) {
    throw new AppException(400, `${relativePath} could not be read as a PDF (${e?.name ?? 'error'})`);
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

async function docxText(documents, data, relativePath) {
  if (!documents?.mammoth) {
    throw new AppException(400, `${relativePath} is a Word document - ${DOCUMENTS_EXTRA}`);
  }
  try {
    const converted = await documents.mammoth.convertToHtml({ buffer: Buffer.from(data) });
    return htmlToText(converted.value).text;
  } catch (e) {
    throw new AppException(400, `${relativePath} could not be read as a Word document (${e?.name ?? 'error'})`);
  }
}

// --- how a web address is read: the same in both packs -------------------------------------------
//
// A URL - the url argument, the Location of a redirect, a link of a page - is taken apart by the
// rules below and written back in one form, so both packs take the same text for the same address,
// compare it and ask for it in the same words, and neither depends on its runtime's own reader:
//
// - what a browser strips is stripped first: the controls and the space at the ends, and every tab
//   and line break inside;
// - the scheme is http or https, in any letter case, followed by two slashes;
// - no credentials; the host is a name in letters, digits, hyphens, dots and underscores, written
//   in lower case, or an IPv4 address in dotted decimal - four numbers from 0 to 255 without leading
//   zeros, and no other spelling of a number - or an IPv6 address in brackets, without a zone,
//   written in its one short form; the port is ASCII digits from 1 to 65535, left out when it is
//   the scheme's own;
// - in the path and the query a character a URI does not carry as it is becomes its UTF-8 bytes
//   percent-encoded, an escape keeps its two digits in upper case - or becomes the letter, digit,
//   hyphen, dot, underscore or tilde it stands for - and the path loses its . and .. segments;
// - an empty path is /, an empty query is none, and the fragment is no part of the address;
// - an address longer than 8192 characters in that form is refused.

// a map: a scheme comes from a URL's text, and matches the table's own keys only
const DEFAULT_PORTS = new Map([['http', 80], ['https', 443]]);
// what a URL is told when it is no http(s) address, or none the reader can take apart
const NOT_A_WEB_ADDRESS = 'url must start with https:// (or http:// for a host listed with it)';
const INVALID_PORT = 'url has an invalid port';
const INVALID_HOST = 'url has an invalid host (a name is written in letters, digits, hyphens, dots and underscores)';
const NOT_DOTTED_DECIMAL = 'is not an address in dotted decimal (four numbers from 0 to 255, without leading zeros)';
// the longest address the tools take, counted in its one form: about what a server's request line
// holds. A page may write a link of any length, and a robots.txt is asked about every one of them
export const MAX_URL_LENGTH = 8192;
const TOO_LONG = `url is longer than ${MAX_URL_LENGTH} characters`;
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;
const HOST_NAME = /^[A-Za-z0-9._-]+$/;
// a host whose last label spells a number - digits, or 0x and hexadecimal digits - is an address
const NUMBER_LABEL = /(?:^|\.)(?:\d+|0x[0-9a-f]*)$/;
const DOTTED_DECIMAL = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
// what an address is rewritten at: an escape, and a character a URI does not carry as it is
const REWRITTEN = /%[0-9A-Fa-f]{2}|[^A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]/gu;
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const UTF8 = new TextEncoder();

// a URL without what a browser strips before it reads one: the controls and the space at its ends,
// and every tab and line break inside
function stripped(text) {
  let start = 0;
  let end = text.length;
  while (start < end && text.codePointAt(start) <= 0x20) start++;
  while (end > start && text.codePointAt(end - 1) <= 0x20) end--;
  return text.slice(start, end).replace(/[\t\n\r]/g, '');
}

// an escape in its one form - the character itself when a URI never needs it escaped, else its two
// digits in upper case - and any other character as its UTF-8 bytes, percent-encoded; half of a
// surrogate pair is the replacement character, as the encoder writes it
function rewritten(text) {
  if (text.length === 3) {
    const char = String.fromCodePoint(Number.parseInt(text.slice(1), 16));
    return UNRESERVED.test(char) ? char : text.toUpperCase();
  }
  return Array.from(UTF8.encode(text), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('');
}

/** A path, a query or a fragment in its one form: what a URI carries as it is stays, and the rest is percent-encoded. */
function escaped(text) {
  return text.replace(REWRITTEN, rewritten);
}

/**
 * A path in its one form, without its . and .. segments (RFC 3986, 5.2.4): a .. takes the segment
 * before it and never the root, and a path that ends in one ends in a slash.
 */
function pathOf(text) {
  const kept = [];
  const segments = escaped(text || '/').split('/').slice(1);
  segments.forEach((segment, index) => {
    if (segment === '..' && kept.length) kept.pop();
    if (segment !== '.' && segment !== '..') kept.push(segment);
    else if (index === segments.length - 1) kept.push('');
  });
  return `/${kept.join('/')}`;
}

/**
 * An IPv6 address in its one short form: its groups in lower-case hexadecimal without leading zeros,
 * and the first of its longest runs of two or more zero groups as a double colon - the form the URL
 * standard writes, which the runtime gives of a text that is such an address. Undefined for a text
 * the runtime's reader does not take.
 */
function ipv6Text(text) {
  try {
    return new URL(`http://[${text}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
}

// the port a URL names - ASCII digits, from 1 to 65535 - or the scheme's own for none
function urlPort(text, defaultPort) {
  if (!text) return defaultPort;
  const port = DIGITS.test(text) ? whole(text) : undefined;
  if (port === undefined || port < 1 || port > 65535) {
    throw new AppException(400, INVALID_PORT);
  }
  return port;
}

// what the brackets of a URL hold, as the short form of the IPv6 address it is; a zone, an IPv4
// address and anything else is no address the tools read
function bracketedAddress(inside) {
  const address = inside.includes('%') || isIP(inside) !== 6 ? undefined : ipv6Text(inside);
  if (address === undefined) {
    throw new AppException(400, NOT_A_WEB_ADDRESS);
  }
  return address;
}

// the host a URL names outside brackets, in lower case: a name, or an IPv4 address in dotted decimal -
// which a host is as soon as its last label spells a number - without the dots at its end
function urlHost(name) {
  const host = name.toLowerCase();
  const bare = withoutTrailingDots(host);
  if (!bare) {
    throw new AppException(400, 'url has no host');
  }
  if (!HOST_NAME.test(name)) {
    throw new AppException(400, INVALID_HOST);
  }
  if (!NUMBER_LABEL.test(bare)) return host;
  if (!DOTTED_DECIMAL.test(bare) || bare.split('.').some((part) => Number(part) > 255)) {
    throw new AppException(400, `${name} ${NOT_DOTTED_DECIMAL}`);
  }
  return bare;
}

// the host and the port of a URL's authority: an address in brackets and what follows them, or a
// name up to its first colon
function urlHostAndPort(authority, defaultPort) {
  if (!authority.startsWith('[')) {
    const colon = authority.indexOf(':');
    const name = colon < 0 ? authority : authority.slice(0, colon);
    return { host: urlHost(name), port: urlPort(colon < 0 ? '' : authority.slice(colon + 1), defaultPort) };
  }
  const close = authority.indexOf(']');
  const rest = authority.slice(close + 1);
  if (close < 0 || (rest && !rest.startsWith(':'))) {
    throw new AppException(400, NOT_A_WEB_ADDRESS);
  }
  return { host: bracketedAddress(authority.slice(1, close)), port: urlPort(rest.slice(1), defaultPort) };
}

// a URL or a reference as its part before the query, its query - undefined for none - and its fragment
function splitReference(text) {
  const hash = text.indexOf('#');
  const rest = hash < 0 ? text : text.slice(0, hash);
  const mark = rest.indexOf('?');
  return {
    head: mark < 0 ? rest : rest.slice(0, mark),
    query: mark < 0 ? undefined : rest.slice(mark + 1),
    fragment: hash < 0 ? '' : text.slice(hash + 1)
  };
}

/**
 * A web address taken apart, each part in its one form - the scheme, the host (an IPv6 address
 * without its brackets), the port it means, the path, the query and the fragment, empty for none -
 * with what is made of them: the authority (the host, in brackets when it is an IPv6 address, and
 * the port when it is not the scheme's own), the target (the path and the query, as a request names
 * them), the url (the address in its one form, without its fragment) and the href (with it).
 */
function webAddress(scheme, host, port, path, query, fragment = '') {
  const bracketed = host.includes(':') ? `[${host}]` : host;
  const authority = port === DEFAULT_PORTS.get(scheme) ? bracketed : `${bracketed}:${port}`;
  const target = query ? `${path}?${query}` : path;
  const url = `${scheme}://${authority}${target}`;
  const href = fragment ? `${url}#${fragment}` : url;
  // an address the tools take: a longer one is a 400, so what is asked of a robots.txt and of a server has a bound
  if (href.length > MAX_URL_LENGTH) {
    throw new AppException(400, TOO_LONG);
  }
  return { scheme, host, port, path, query, fragment, authority, target, url, href };
}

/** A URL taken apart by the rules above; one they do not take is a 400 that names the rule. */
export function readUrl(text) {
  const { head, query, fragment } = splitReference(stripped(text));
  const scheme = SCHEME.exec(head);
  const name = scheme ? scheme[1].toLowerCase() : '';
  if (!scheme || !DEFAULT_PORTS.has(name) || !head.startsWith('//', scheme[0].length)) {
    throw new AppException(400, NOT_A_WEB_ADDRESS);
  }
  const rest = head.slice(scheme[0].length + 2);
  const slash = rest.indexOf('/');
  const authority = slash < 0 ? rest : rest.slice(0, slash);
  if (authority.includes('@')) {
    throw new AppException(400, 'url must not carry credentials');
  }
  const { host, port } = urlHostAndPort(authority, DEFAULT_PORTS.get(name));
  return webAddress(name, host, port, pathOf(slash < 0 ? '' : rest.slice(slash)), escaped(query ?? ''), escaped(fragment));
}

/**
 * A reference as the address it names when it is read at a base address (RFC 3986, 5.2): an address
 * of its own, one that starts at the base's scheme, at its host or at its path, or the base itself
 * with another query or fragment. A reference that names the base's own scheme and no host is read
 * as what follows the scheme, the loose reading of 5.2.2.
 */
function resolved(base, text) {
  const { head: written, query, fragment } = splitReference(text);
  const scheme = SCHEME.exec(written);
  if (scheme && (scheme[1].toLowerCase() !== base.scheme || written.startsWith('//', scheme[0].length))) return readUrl(text);
  const head = scheme ? written.slice(scheme[0].length) : written;
  if (head.startsWith('//')) return readUrl(`${base.scheme}:${text}`);
  let path = base.path;
  if (head.startsWith('/')) path = head;
  else if (head) path = base.path.slice(0, base.path.lastIndexOf('/') + 1) + head;
  const ownQuery = !head && query === undefined ? base.query : query ?? '';
  return webAddress(base.scheme, base.host, base.port, pathOf(path), escaped(ownQuery), escaped(fragment));
}

/**
 * A reference found at an address - a link of a page, the Location of a redirect - as the address it
 * names, in its one form and with its fragment. A reference that names no web address stays as it
 * is written, without what a browser strips from it.
 */
export function resolveUrl(base, reference) {
  const text = stripped(reference);
  try {
    return resolved(readUrl(base), text).href;
  } catch (e) {
    if (!(e instanceof AppException)) throw e;
    return text;
  }
}

// --- HTML to text, in-house ----------------------------------------------------------------------

const DROP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'nav', 'header', 'footer']);
// an element marked as page chrome by its ARIA role is dropped like the tags above, and so is one
// hidden from assistive technology - a documentation site's sidebar is a div with role="navigation"
// as often as a nav
const DROP_ROLES = new Set(['navigation', 'banner', 'contentinfo']);
const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'main', 'aside', 'blockquote', 'pre', 'ul', 'ol', 'li', 'table',
  'tr', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'form', 'fieldset', 'hr', 'address', 'details', 'summary']);
// the two tables a name from a page is looked up in are maps: a name matches their own keys, never what an object inherits
const HEADINGS = new Map([['h1', 1], ['h2', 2], ['h3', 3], ['h4', 4], ['h5', 5], ['h6', 6]]);
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr', 'param']);
// elements whose content is raw text until their closing tag
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);
const SPACES = /[ \t\r\n\f\v]+/g;
const ENTITIES = new Map(Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', laquo: '\u00ab', raquo: '\u00bb', lsquo: '\u2018', rsquo: '\u2019',
  ldquo: '\u201c', rdquo: '\u201d', bull: '\u2022', middot: '\u00b7', deg: '\u00b0', times: '\u00d7', euro: '\u20ac',
  pound: '\u00a3', yen: '\u00a5', cent: '\u00a2', sect: '\u00a7', para: '\u00b6', plusmn: '\u00b1', frac12: '\u00bd',
  eacute: '\u00e9', egrave: '\u00e8', ecirc: '\u00ea', agrave: '\u00e0', aacute: '\u00e1', acirc: '\u00e2', auml: '\u00e4',
  ouml: '\u00f6', uuml: '\u00fc', oacute: '\u00f3', iacute: '\u00ed', uacute: '\u00fa', ccedil: '\u00e7', ntilde: '\u00f1',
  szlig: '\u00df', Eacute: '\u00c9', Auml: '\u00c4', Ouml: '\u00d6', Uuml: '\u00dc', larr: '\u2190', rarr: '\u2192'
}));

/** HTML character references decoded: the named ones a page commonly carries, and every numeric one. */
export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]*);/g, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (Number.isNaN(code) || code <= 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return ENTITIES.get(body) ?? whole;
  });
}

// an attribute: its name, then perhaps = and a value in double quotes, in single quotes or bare -
// one expression, written as its two parts
const ATTRIBUTE_NAME = /([^\s"'<>/=]+)/;
const ATTRIBUTE_VALUE = /"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)/;
const ATTRIBUTE = new RegExp(String.raw`${ATTRIBUTE_NAME.source}(?:\s*=\s*(?:${ATTRIBUTE_VALUE.source}))?`, 'g');

function parseAttributes(text) {
  const attrs = [];
  for (const match of text.matchAll(ATTRIBUTE)) {
    const value = match[2] ?? match[3] ?? match[4];
    attrs.push([match[1].toLowerCase(), value === undefined ? undefined : decodeEntities(value)]);
  }
  return attrs;
}

// a text without the newlines at its start and at its end - the lines in between stay as they are
function trimNewlines(text) {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '\n') start++;
  while (end > start && text[end - 1] === '\n') end--;
  return text.slice(start, end);
}

function isChrome(attrs) {
  for (const [name, value] of attrs) {
    if (name === 'role' && DROP_ROLES.has(String(value ?? '').trim().toLowerCase())) return true;
    if (name === 'aria-hidden' && String(value ?? '').trim().toLowerCase() === 'true') return true;
  }
  return false;
}

/**
 * A small reader of HTML for a model: script, style, nav, header and footer dropped, the text of
 * the rest kept, with headings, list items, paragraphs, code and links rendered as readable text or
 * as Markdown. Enough for documentation and articles.
 */
class HtmlText {
  constructor(baseUrl = '', { markdown = false } = {}) {
    this.baseUrl = baseUrl;
    this.markdown = markdown;
    this.title = '';
    this.links = [];
    this.blocks = [];
    this.current = [];
    this.drop = 0;
    this.pre = 0;
    this.inTitle = false;
    this.heading = undefined;
    this.listDepth = 0;
    this.itemPrefix = undefined;
    this.href = undefined;
    this.linkText = [];
  }

  flush() {
    const text = this.current.join('');
    this.current = [];
    if (this.pre) {
      const body = trimNewlines(text);
      if (body.trim()) {
        this.blocks.push(this.markdown ? '```\n' + body + '\n```' : body);
      }
      return;
    }
    const body = text.replace(SPACES, ' ').trim();
    if (!body) return;
    if (this.heading !== undefined) {
      this.blocks.push(this.markdown ? `${'#'.repeat(this.heading)} ${body}` : body);
    } else if (this.itemPrefix !== undefined) {
      this.blocks.push(`${this.itemPrefix}${body}`);
    } else {
      this.blocks.push(body);
    }
  }

  openBlock() {
    this.endLink();
    this.flush();
  }

  /** Close the open link, if any: its target is collected and, in Markdown, written after its text. */
  endLink() {
    if (this.href === undefined) return;
    this.links.push(this.href.split('#', 1)[0]);
    const label = this.linkText.join('').replace(SPACES, ' ').trim();
    if (this.markdown && label) {
      this.current.push(`](${this.href})`);
    }
    this.href = undefined;
    this.linkText = [];
  }

  startTag(tag, attrs) {
    if (this.drop) {
      if (!VOID_TAGS.has(tag)) this.drop += 1;
      return;
    }
    if (DROP_TAGS.has(tag) || (!VOID_TAGS.has(tag) && isChrome(attrs))) {
      this.openBlock();
      this.drop = 1;
      return;
    }
    if (tag === 'title') {
      this.inTitle = true;
      return;
    }
    if (this.startStructure(tag)) return;
    this.startContent(tag, attrs);
  }

  /** A heading, a list, a list item or preformatted text opens a block and sets its mark; true when the tag was one of them. */
  startStructure(tag) {
    if (HEADINGS.has(tag)) {
      this.openBlock();
      this.heading = HEADINGS.get(tag);
      return true;
    }
    if (tag === 'ul' || tag === 'ol') {
      this.openBlock();
      this.listDepth += 1;
      return true;
    }
    if (tag === 'li') {
      this.openBlock();
      this.itemPrefix = '  '.repeat(Math.max(0, this.listDepth - 1)) + '- ';
      return true;
    }
    if (tag === 'pre') {
      this.openBlock();
      this.pre += 1;
      return true;
    }
    return false;
  }

  /** The rest: a line break, a link, inline code and a table cell stay in the current block; any other block element opens a new one. */
  startContent(tag, attrs) {
    if (tag === 'br') {
      this.current.push(this.pre ? '\n' : ' ');
      return;
    }
    if (tag === 'a') {
      this.startLink(attrs);
      return;
    }
    if (tag === 'code' && !this.pre) {
      if (this.markdown) this.current.push('`');
      return;
    }
    if (tag === 'td' || tag === 'th') {
      this.current.push(' ');
      return;
    }
    if (BLOCK_TAGS.has(tag)) this.openBlock();
  }

  /**
   * Open a link when the element has a target a reader can follow - not a fragment, a script, a mail
   * or a phone link, told once what a browser strips from a target is gone; the link that was open
   * is closed first.
   */
  startLink(attrs) {
    const target = stripped(attrs.find(([name]) => name === 'href')?.[1] ?? '');
    if (target && !/^(#|javascript:|mailto:|tel:)/i.test(target)) {
      this.endLink();
      this.href = this.baseUrl ? resolveUrl(this.baseUrl, target) : target;
      this.linkText = [];
    }
  }

  endTag(tag) {
    if (this.drop) {
      if (!VOID_TAGS.has(tag)) this.drop -= 1;
      return;
    }
    if (tag === 'title') {
      this.inTitle = false;
      return;
    }
    if (HEADINGS.has(tag)) {
      this.flush();
      this.heading = undefined;
      return;
    }
    if (tag === 'ul' || tag === 'ol') {
      this.flush();
      this.listDepth = Math.max(0, this.listDepth - 1);
      this.itemPrefix = undefined;
      return;
    }
    if (tag === 'li') {
      this.flush();
      this.itemPrefix = undefined;
      return;
    }
    if (tag === 'pre') {
      this.flush();
      this.pre = Math.max(0, this.pre - 1);
      return;
    }
    if (tag === 'a') {
      this.endLink();
      return;
    }
    if (tag === 'code' && !this.pre) {
      if (this.markdown) this.current.push('`');
      return;
    }
    if (BLOCK_TAGS.has(tag)) {
      this.endLink();
      this.flush();
    }
  }

  text(data) {
    if (this.drop) return;
    if (this.inTitle) {
      this.title += data;
      return;
    }
    if (this.href !== undefined) {
      if (this.markdown && !this.linkText.length && data.trim()) this.current.push('[');
      this.linkText.push(data);
    }
    this.current.push(data);
  }

  close() {
    this.endLink();
    this.flush();
  }

  get rendered() {
    return this.blocks.join('\n\n');
  }
}

// how a tag starts: `<`, a slash when it closes an element, and the name
const TAG_START = /^<(\/?)([A-Za-z][A-Za-z0-9:-]*)/;

/**
 * The tag a text starts with, as [the tag, its closing slash, its name, its attributes, its
 * self-closing slash], or undefined when the text starts with none that ends inside it. A tag ends
 * at the first `>` after its name; a slash right before that `>` closes the element itself.
 */
function tagAt(text) {
  const head = TAG_START.exec(text);
  if (!head) return undefined;
  const [start, closing, name] = head;
  const end = text.indexOf('>', start.length);
  if (end < 0) return undefined;
  const selfClosing = end > start.length && text[end - 1] === '/' ? '/' : '';
  return [text.slice(0, end + 1), closing, name, text.slice(start.length, end - selfClosing.length), selfClosing];
}

/**
 * Where the comment, the doctype or the processing instruction that starts at a `<` ends - the end
 * of the document when it never closes - or undefined when the `<` starts none of them.
 */
function skipMarkup(html, lt) {
  if (html.startsWith('<!--', lt)) {
    const end = html.indexOf('-->', lt + 4);
    return end < 0 ? html.length : end + 3;
  }
  if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
    const end = html.indexOf('>', lt);
    return end < 0 ? html.length : end + 1;
  }
  return undefined;
}

/**
 * The content of a raw-text element, which starts at an index, given to the reader whole - with its
 * entities decoded in a title and a textarea - and the index after its closing tag, or the end of
 * the document when it has none.
 */
function readRawText(html, start, tag, reader) {
  const close = new RegExp(String.raw`</${tag}\s*>`, 'i');
  const rest = html.slice(start);
  const found = close.exec(rest);
  const raw = found ? rest.slice(0, found.index) : rest;
  reader.text(tag === 'title' || tag === 'textarea' ? decodeEntities(raw) : raw);
  return found ? start + found.index + found[0].length : html.length;
}

/**
 * The tag at a `<`, given to the reader - an end tag, or a start tag with its attributes, followed
 * by its end when it closes itself and by its content when it is raw text - and the index after it.
 * A `<` that starts no tag is text.
 */
function readTag(html, lt, reader) {
  const match = tagAt(html.slice(lt, lt + 4096));
  if (!match) {
    reader.text('<');
    return lt + 1;
  }
  const [whole, closing, rawName, attrText, selfClosing] = match;
  const tag = rawName.toLowerCase();
  const next = lt + whole.length;
  if (closing) {
    reader.endTag(tag);
    return next;
  }
  const attrs = parseAttributes(attrText);
  reader.startTag(tag, attrs);
  if (selfClosing && !VOID_TAGS.has(tag)) {
    reader.endTag(tag);
    return next;
  }
  if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
    const after = readRawText(html, next, tag, reader);
    reader.endTag(tag);
    return after;
  }
  return next;
}

/** Feed an HTML document to a reader: comments and doctype skipped, raw-text elements kept whole, tags with their attributes. */
export function tokenizeHtml(html, reader) {
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      reader.text(decodeEntities(html.slice(i)));
      break;
    }
    if (lt > i) reader.text(decodeEntities(html.slice(i, lt)));
    i = skipMarkup(html, lt) ?? readTag(html, lt, reader);
  }
  reader.close();
}

/**
 * A page's title, its readable text (Markdown when asked) and the absolute links it carries, in
 * document order and without fragments.
 */
export function htmlToText(html, baseUrl = '', { markdown = false } = {}) {
  const reader = new HtmlText(baseUrl, { markdown });
  tokenizeHtml(html, reader);
  const links = [];
  for (const link of reader.links) {
    if (!links.includes(link)) links.push(link);
  }
  return { title: reader.title.replace(SPACES, ' ').trim(), text: reader.rendered, links };
}

// --- the web, inside an allowlist -------------------------------------------------------------

// a host name without the dots at its end - read from the end, so dots inside the name cost nothing
function withoutTrailingDots(host) {
  let end = host.length;
  while (end > 0 && host[end - 1] === '.') end--;
  return host.slice(0, end);
}

/**
 * docs.example.com, *.example.com, http://127.0.0.1, docs.example.com:8443: a host pattern with an
 * optional scheme and port; a path, a query or credentials are refused.
 */
export function parseHostRules(entries) {
  const rules = [];
  for (const entry of entries) rules.push(hostRule(entry));
  return rules;
}

// one entry as a rule: its scheme - https unless it names one - its host pattern in lower case, and its port
function hostRule(entry) {
  let text = trimBlanks(entry);
  let scheme = 'https';
  if (text.includes('://')) {
    [scheme, text] = [text.slice(0, text.indexOf('://')).toLowerCase(), text.slice(text.indexOf('://') + 3)];
    if (scheme !== 'http' && scheme !== 'https') {
      throw new ToolsError(`${WEB_ALLOW}: ${entry} - the scheme must be http or https`);
    }
  }
  if (text.includes('/') || text.includes('?') || text.includes('@') || !text) {
    throw notAHostPattern(entry);
  }
  const { host, port } = hostAndPort(entry, text);
  return { pattern: withoutTrailingDots(host.toLowerCase()), scheme, port };
}

function notAHostPattern(entry) {
  return new ToolsError(`${WEB_ALLOW}: ${entry} is not a host pattern (a host, a *.pattern, optionally with http:// or a :port)`);
}

/**
 * The host of a pattern, and its port when it names one: [::1]:8080 for an address in brackets, host:8443 when
 * there is one colon. Brackets that hold no address are a class of the pattern ([ab].example.com); brackets that
 * never close, and an address in brackets with anything but a port after it, are no host pattern.
 */
function hostAndPort(entry, text) {
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close < 0) throw notAHostPattern(entry);
    const address = addressText(text.slice(1, close));
    const rest = text.slice(close + 1);
    if (address !== undefined) {
      if (rest && !rest.startsWith(':')) throw notAHostPattern(entry);
      return { host: address, port: rest ? portOf(entry, rest.slice(1)) : undefined };
    }
  }
  if ((text.match(/:/g) ?? []).length === 1) {
    return { host: text.slice(0, text.indexOf(':')), port: portOf(entry, text.slice(text.indexOf(':') + 1)) };
  }
  return { host: addressText(text) ?? text, port: undefined };
}

// an address as a URL's host names it - an IPv6 address in its one short form - or undefined for a
// text that is no address, or one with a zone, which no URL the tools read can name
function addressText(text) {
  const family = text.includes('%') ? 0 : isIP(text);
  if (!family) return undefined;
  return family === 6 ? ipv6Text(text) : text;
}

// the port an entry names: ASCII digits, from 1 to 65535
function portOf(entry, text) {
  if (!DIGITS.test(text)) {
    throw new ToolsError(`${WEB_ALLOW}: ${entry} - the port must be a number`);
  }
  const port = whole(text);
  if (port === undefined || port < 1 || port > 65535) {
    throw new ToolsError(`${WEB_ALLOW}: ${entry} - the port must be between 1 and 65535`);
  }
  return port;
}

/** A host rule as a log or a health report shows it. */
export function ruleText(rule) {
  const port = rule.port !== undefined ? `:${rule.port}` : '';
  return rule.scheme === 'http' || port ? `${rule.scheme}://${rule.pattern}${port}` : rule.pattern;
}

/**
 * fnmatch's `*`, `?` and `[seq]` over a host name, case-sensitively on the lower-cased host - the grammar
 * of one segment of a glob, read and matched by the same functions.
 */
function hostMatches(host, pattern) {
  return matchName(globSegment(pattern), host);
}

// a row of the table below - a block and its kind, `public` for none - as the family the block belongs to,
// the block as the runtime's own subnet list, and the kind
function rangeOf([block, kind]) {
  const [address, prefix] = block.split('/');
  const family = isIP(address);
  const subnet = new BlockList();
  subnet.addSubnet(address, Number(prefix), `ipv${family}`);
  return { family, subnet, kind: kind === 'public' ? undefined : kind };
}

// The address blocks the web tools refuse by default, each with the kind a refusal names and, for the reader,
// what the block is. The first row that holds an address decides, and a row holds only addresses of its own
// family. An IPv4 address is public unless a row holds it: the rows are the special-purpose blocks that are
// not globally reachable, and the shared address space. An IPv6 address is public only inside the global
// unicast block and outside the four blocks set aside within it; every other IPv6 address is refused by the
// last row, an IPv4-mapped one among them, so no block has to be listed to be refused. The Python twin carries
// the same text.
const ADDRESS_TABLE = `
127.0.0.0/8       loopback
169.254.0.0/16    link-local
224.0.0.0/4       multicast
0.0.0.0/32        unspecified
0.0.0.0/8         private       this network
10.0.0.0/8        private
100.64.0.0/10     private       the shared address space of carrier-grade NAT
172.16.0.0/12     private
192.0.0.0/24      private       IETF protocol assignments
192.0.2.0/24      private       documentation
192.168.0.0/16    private
198.18.0.0/15     private       benchmarking
198.51.100.0/24   private       documentation
203.0.113.0/24    private       documentation
240.0.0.0/4       private       reserved, the limited broadcast address among it
::1/128           loopback
fe80::/10         link-local
ff00::/8          multicast
::/128            unspecified
fc00::/7          private       unique local
2001::/23         private       IETF protocol assignments, Teredo among them
2001:db8::/32     private       documentation
2002::/16         private       6to4
3fff::/20         private       documentation
2000::/3          public        global unicast
::/0              reserved      every other IPv6 address, the IPv4-mapped ones among them
`;
const ADDRESS_RANGES = ADDRESS_TABLE.split('\n').filter(Boolean).map((line) => rangeOf(line.split(/\s+/)));

/**
 * Why an address is refused by default - loopback, private, link-local, multicast, reserved or unspecified - or
 * undefined for a public address: the kind of the first row of the table that holds it. A block holds only
 * addresses of its own family, so an IPv4-mapped IPv6 address is an IPv6 address outside the global unicast
 * block, and is refused. The runtime's own subnet list reads the address, in any spelling.
 */
export function addressKind(address) {
  const text = address.split('%', 1)[0];
  const family = isIP(text);
  // a text that is no address is refused
  if (!family) return 'reserved';
  return ADDRESS_RANGES.find((range) => range.family === family && range.subnet.check(text, `ipv${family}`))?.kind;
}

/** The allowlist and the limits of the web tools. */
export class WebSandbox {
  constructor({ rules, allowPrivate = false, maxBytes = DEFAULT_WEB_MAX_BYTES, timeoutMs = DEFAULT_WEB_TIMEOUT_MS,
    crawlMaxPages = CRAWL_PAGES_CAP, crawlDelayMs = DEFAULT_CRAWL_DELAY_MS, pageMaxChars = DEFAULT_PAGE_MAX_CHARS,
    lookup = dnsLookup }) {
    this.rules = rules;
    this.allowPrivate = allowPrivate;
    this.maxBytes = maxBytes;
    this.timeoutMs = timeoutMs;
    this.crawlMaxPages = crawlMaxPages;
    this.crawlDelayMs = crawlDelayMs;
    this.pageMaxChars = pageMaxChars;
    this.lookup = lookup;
  }

  /** Whether a host is listed at all, and whether it is allowed over this scheme and port. */
  matches(host, scheme, port) {
    let listed = false;
    for (const rule of this.rules) {
      if (!hostMatches(host, rule.pattern)) continue;
      listed = true;
      if ((scheme === 'https' || rule.scheme === 'http') && (rule.port === undefined || rule.port === port)) {
        return { listed: true, allowed: true };
      }
    }
    return { listed, allowed: false };
  }

  /**
   * The URL a tool may fetch, by the allowlist alone (no network): an http(s) URL without
   * credentials, whose host is listed for its scheme and port. Anything else is a 400 that names
   * the rule. The URL comes back in its one form, the fragment dropped.
   */
  checkUrl(url) {
    const address = readUrl(trimBlanks(url));
    const { scheme, port } = address;
    const host = withoutTrailingDots(address.host);
    const { listed, allowed } = this.matches(host, scheme, port);
    if (!allowed) {
      if (listed && scheme === 'http') {
        throw new AppException(400, `${host} is allowed over https only - list it as http://${host} to allow http`);
      }
      if (listed) {
        throw new AppException(400, `${host} is not allowed on port ${port} (${WEB_ALLOW})`);
      }
      throw new AppException(400, `${host} is not one of the sites this agent may reach (${WEB_ALLOW})`);
    }
    const hostname = address.host.includes(':') ? `[${address.host}]` : address.host;
    return { url: address.url, scheme, host, port, hostname, pathname: address.path, search: address.query ? `?${address.query}` : '' };
  }

  /**
   * The address a host resolves to, checked against the private ranges, so the request is made to
   * the address that was checked and a second resolution cannot point elsewhere.
   */
  async pin(host) {
    let addresses;
    if (isIP(host)) {
      addresses = [{ address: host, family: isIP(host) }];
    } else {
      try {
        addresses = await this.lookup(host, { all: true });
      } catch {
        throw new AppException(502, `${host} cannot be resolved`);
      }
      if (!addresses?.length) {
        throw new AppException(502, `${host} cannot be resolved`);
      }
    }
    if (!this.allowPrivate) {
      for (const { address } of addresses) {
        const kind = addressKind(address);
        if (kind !== undefined) {
          throw new AppException(400, `${host} resolves to a ${kind} address, which is refused (${WEB_ALLOW_PRIVATE})`);
        }
      }
    }
    const preferred = addresses.find((a) => a.family === 4) ?? addresses[0];
    return { address: preferred.address, family: preferred.family };
  }
}

/** The web tools' sandbox from the configuration - undefined when tools.web.allow is empty, so the web tools do not register. */
export function loadWebSandbox({ log = defaultLog } = {}) {
  const entries = listSetting(WEB_ALLOW);
  if (!entries.length) return undefined;
  return new WebSandbox({
    rules: parseHostRules(entries),
    allowPrivate: boolSetting(WEB_ALLOW_PRIVATE, false),
    maxBytes: intSetting(WEB_MAX_BYTES, DEFAULT_WEB_MAX_BYTES, { floor: 1024, log }),
    timeoutMs: intSetting(WEB_TIMEOUT_MS, DEFAULT_WEB_TIMEOUT_MS, { floor: MIN_WEB_TIMEOUT_MS, most: MAX_TIMER_MS, log }),
    crawlMaxPages: intSetting(WEB_CRAWL_MAX_PAGES, CRAWL_PAGES_CAP, { cap: CRAWL_PAGES_CAP, log }),
    crawlDelayMs: intSetting(WEB_CRAWL_DELAY_MS, DEFAULT_CRAWL_DELAY_MS, { floor: 0, most: MAX_TIMER_MS, log }),
    pageMaxChars: intSetting(WEB_PAGE_MAX_CHARS, DEFAULT_PAGE_MAX_CHARS, { floor: 100, log })
  });
}

const TEXT_TYPES = new Set(['application/json', 'application/xml', 'application/javascript', 'application/x-yaml', 'application/yaml']);

function isHtmlType(type) {
  return type === 'text/html' || type === 'application/xhtml+xml';
}

function isTextType(type) {
  return type.startsWith('text/') || TEXT_TYPES.has(type) || type.endsWith('+json') || type.endsWith('+xml');
}

const META_CHARSET = /<meta[^>]+charset=["']?\s*([\w.:-]+)/i;

/** The body as text: the charset of the content type, else the one a meta tag names, else UTF-8; undecodable bytes are replaced, never an error. */
export function decodeBody(fetched) {
  let charset = fetched.charset;
  if (!charset && isHtmlType(fetched.contentType)) {
    const match = META_CHARSET.exec(fetched.data.subarray(0, 4096).toString('latin1'));
    if (match) charset = match[1];
  }
  for (const name of [charset, 'utf-8']) {
    if (!name) continue;
    try {
      return new TextDecoder(name).decode(fetched.data);
    } catch {
      // an unknown charset: fall back
    }
  }
  return new TextDecoder('utf-8').decode(fetched.data);
}

function hostHeader(target) {
  const defaultPort = target.scheme === 'https' ? 443 : 80;
  const host = target.hostname.includes(':') && !target.hostname.startsWith('[') ? `[${target.hostname}]` : target.hostname;
  return target.port === defaultPort ? host : `${host}:${target.port}`;
}

/** One HTTP request to a checked address, the body read up to a byte limit; resolves { status, headers, data, truncated }. */
function requestOnce(target, pinned, { timeoutMs, maxBytes }) {
  return new Promise((resolvePromise, reject) => {
    const client = target.scheme === 'https' ? https : http;
    const lookup = (hostname, options, callback) => {
      const entry = { address: pinned.address, family: pinned.family };
      if (typeof options === 'function') return options(null, entry.address, entry.family);
      return options?.all ? callback(null, [entry]) : callback(null, entry.address, entry.family);
    };
    const request = client.request({
      protocol: `${target.scheme}:`,
      hostname: target.hostname.replace(/^\[|\]$/g, ''),
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      lookup,
      servername: target.scheme === 'https' && !isIP(target.host) ? target.host : undefined,
      headers: {
        Host: hostHeader(target),
        'User-Agent': USER_AGENT,
        Accept: 'text/html, application/xhtml+xml, text/*;q=0.9, application/json;q=0.8, */*;q=0.1',
        'Accept-Encoding': 'identity'
      },
      timeout: timeoutMs
    }, (response) => {
      const chunks = [];
      let size = 0;
      let truncated = false;
      response.on('data', (chunk) => {
        const room = maxBytes - size;
        if (chunk.length >= room) {
          chunks.push(chunk.subarray(0, room));
          size += room;
          truncated = chunk.length > room || !response.complete;
          response.destroy();
          finish();
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        resolvePromise({ status: response.statusCode ?? 0, headers: response.headers, data: Buffer.concat(chunks), truncated });
      };
      response.on('end', finish);
      response.on('close', finish);
      response.on('error', (e) => {
        if (!finished) {
          finished = true;
          clearTimeout(deadline);
          reject(e);
        }
      });
    });
    const deadline = setTimeout(() => request.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
    request.on('timeout', () => request.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    request.on('error', (e) => {
      clearTimeout(deadline);
      reject(e);
    });
    request.end();
  });
}

// --- robots.txt, read by RFC 9309 - the same reader in both packs --------------------------------

// a text without the spaces and the tabs at its start and at its end - read from the ends, so a
// line of any length costs its length once
function trimSpaces(text) {
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === ' ' || text[start] === '\t')) start++;
  while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  return text.slice(start, end);
}

// one line of robots.txt as its field, in lower case, and its value; undefined for a line without a
// colon. A comment runs from a # to the end of the line.
function robotsLine(line) {
  const hash = line.indexOf('#');
  const text = hash < 0 ? line : line.slice(0, hash);
  const colon = text.indexOf(':');
  if (colon < 0) return undefined;
  return { field: trimSpaces(text.slice(0, colon)).toLowerCase(), value: trimSpaces(text.slice(colon + 1)) };
}

/**
 * The groups of a robots.txt, each as the agents it names and its rules - whether a rule allows, and
 * its path pattern. A group starts at a user-agent line, takes the user-agent lines that follow it,
 * and then the Allow and Disallow lines up to the next user-agent line; any other line counts for
 * nothing. A line ends at a carriage return, a line feed, or the two together, and a user-agent line
 * names the product token it starts with: letters, hyphens and underscores.
 */
function robotsGroups(text) {
  const groups = [];
  for (const line of text.split(/\r\n?|\n/)) {
    const { field, value } = robotsLine(line) ?? {};
    if (field === 'user-agent') {
      if (!groups.length || groups.at(-1).rules.length) groups.push({ agents: [], rules: [] });
      groups.at(-1).agents.push(value === '*' ? '*' : /^[A-Za-z_-]*/.exec(value)[0].toLowerCase());
    } else if ((field === 'allow' || field === 'disallow') && groups.length) {
      groups.at(-1).rules.push({ allow: field === 'allow', written: value });
    }
  }
  return groups;
}

/**
 * A part of a robots pattern - what stands between two of its stars - with what a long part is
 * looked for by. The engine's own search may compare a part with the path at every place of the
 * path, as far as the part goes: for a short part that is a bounded number of comparisons a place,
 * for a long one it is not.
 */
function partOf(text) {
  if (text.length <= LONG_LITERAL) return { text };
  const units = unitsOf(text);
  return { text, units, repeats: repeatsOf(units) };
}

/** Where a long part starts in a subject's units at or after a place, or -1: a unit is never looked at again once it is passed. */
function placeOfLong(subject, { units, repeats }, from) {
  let matched = 0;
  for (let at = from; at < subject.length; at++) {
    while (matched > 0 && subject[at] !== units[matched]) matched = repeats[matched - 1];
    if (subject[at] === units[matched]) matched += 1;
    if (matched === units.length) return at - matched + 1;
  }
  return -1;
}

/**
 * Whether a subject is the parts of a pattern in their order, with any run of characters where a
 * star stood between two of them: the first part starts the subject, the last one ends it, and each
 * part between them is looked for once, from where the part before it ended. So the time is bounded
 * by the subject's length plus the pattern's, never by their product - a robots.txt is another
 * site's text, and it is asked about every page.
 */
function inOrder(parts, subject) {
  const first = parts[0].text;
  const last = parts.at(-1).text;
  if (parts.length === 1) return subject === first;
  let at = first.length;
  const end = subject.length - last.length;
  if (end < at || !subject.startsWith(first) || !subject.endsWith(last)) return false;
  let units; // the subject as its units, made once and only when a part is long
  for (let index = 1; index < parts.length - 1; index++) {
    const part = parts[index];
    let found;
    if (part.units) {
      units ??= unitsOf(subject);
      found = placeOfLong(units, part, at);
    } else {
      found = subject.indexOf(part.text, at);
    }
    if (found < 0 || found + part.text.length > end) return false;
    at = found + part.text.length;
  }
  return true;
}

/**
 * The rules of a robots.txt for the tools, by RFC 9309: the rules of every group that names the
 * tools' product token, in any letter case - or, when no group names it, of every group for `*`. A
 * rule without a pattern says nothing. A pattern is compared in the form the tools give a path, and
 * matched part by part between its stars - with a star added at its end unless a $ ends it there -
 * so a rule takes a time bounded by its length plus the path's, however many stars it has.
 *
 * canFetch says whether a path - with its query, as an address names the two - may be fetched: the
 * rule with the longest pattern that matches decides, an Allow before a Disallow of the same length;
 * a path no rule matches is allowed, and so is /robots.txt itself.
 */
export function parseRobots(text) {
  const groups = robotsGroups(text);
  const token = ROBOTS_AGENT.toLowerCase();
  const agent = groups.some((group) => group.agents.includes(token)) ? token : '*';
  const rules = [];
  for (const group of groups.filter((candidate) => candidate.agents.includes(agent))) {
    for (const { allow, written } of group.rules) {
      const pattern = escaped(written);
      if (pattern) {
        const matched = pattern.endsWith('$') ? pattern.slice(0, -1) : `${pattern}*`;
        rules.push({ allow, length: pattern.length, parts: matched.split('*').map(partOf) });
      }
    }
  }
  return {
    canFetch(path) {
      const subject = escaped(path);
      if (subject === '/robots.txt') return true;
      let best = { length: 0, allow: true };
      for (const rule of rules) {
        const better = rule.length > best.length || (rule.length === best.length && rule.allow && !best.allow);
        if (better && inOrder(rule.parts, subject)) best = rule;
      }
      return best.allow;
    }
  };
}

/** Whether a link's path is inside the crawl's include: a prefix when the include starts with a slash, else anywhere in the path - a model names a section as `guides/` as often as `/guides/`. */
function under(path, include) {
  return include.startsWith('/') ? path.startsWith(include) : path.includes(include);
}

// the site an address is on, as a crawl compares it: its scheme, its host and the port it means - the scheme's own when it names none
function siteOf(address) {
  return `${address.scheme}://${address.host}:${address.port}`;
}

// a link as the address it is, or undefined for one that is no web address the tools read
function linkAddress(link) {
  try {
    return readUrl(link);
  } catch (e) {
    if (!(e instanceof AppException)) throw e;
    return undefined;
  }
}

/**
 * The links of a page that a crawl goes on to, one link deeper: the ones on its own site and inside
 * its include, each once, in its one form and without its fragment. A link that is no web address
 * the tools read is passed over.
 */
function followLinks(links, depth, crawl) {
  for (const link of links) {
    const address = linkAddress(link);
    if (address === undefined || siteOf(address) !== crawl.site) continue;
    if (crawl.include && !under(address.path, crawl.include)) continue;
    if (!crawl.seen.has(address.url)) {
      crawl.seen.add(address.url);
      crawl.queue.push([address.url, depth + 1]);
    }
  }
}

/** The two web tools over one allowlist. */
export function createWebTools(sandbox, { log = defaultLog } = {}) {
  /**
   * One URL through the allowlist and the address check, every redirect checked again, the body
   * read up to the byte limit; a timeout is a 408, a transport failure a 502.
   */
  async function fetch(url) {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = sandbox.checkUrl(current);
      const pinned = await sandbox.pin(target.host);
      let response;
      try {
        response = await requestOnce(target, pinned, { timeoutMs: sandbox.timeoutMs, maxBytes: sandbox.maxBytes });
      } catch (e) {
        if (e?.code === 'ETIMEDOUT' || e?.name === 'AbortError') {
          throw new AppException(408, `${target.host} did not answer within ${sandbox.timeoutMs} ms`);
        }
        throw new AppException(502, `${target.host} could not be fetched (${e?.code ?? e?.name ?? 'error'})`);
      }
      const location = response.headers.location;
      if (REDIRECT_STATUSES.includes(response.status) && location) {
        current = resolveUrl(target.url, location);
        continue;
      }
      const [type, ...params] = String(response.headers['content-type'] ?? '').split(';');
      const charsetParam = params.map((p) => p.trim()).find((p) => p.toLowerCase().startsWith('charset='));
      return {
        url: target.url, status: response.status, contentType: type.trim().toLowerCase(),
        charset: charsetParam ? charsetParam.slice(8).replace(/^"|"$/g, '') : undefined, data: response.data,
        truncated: response.truncated
      };
    }
    throw new AppException(400, `too many redirects (more than ${MAX_REDIRECTS})`);
  }

  async function webFetch(_headers, body) {
    const args = argumentsOf(body, WEB_FETCH_ROW);
    const url = stringArg(args, 'url');
    const mode = choiceArg(args, 'as', FETCH_MODES, { defaultValue: 'text' });
    const fetched = await fetch(url);
    const host = readUrl(fetched.url).host;
    if (!isHtmlType(fetched.contentType) && !isTextType(fetched.contentType)) {
      log.info(`web.fetch ${host} ${fetched.status} ${fetched.data.length} bytes - not text`);
      throw new AppException(400, `the response is ${fetched.contentType || 'of an unknown type'}, not text`);
    }
    const page = decodeBody(fetched);
    let title = '';
    let text = page;
    if (isHtmlType(fetched.contentType) && mode !== 'raw') {
      ({ title, text } = htmlToText(page, fetched.url, { markdown: mode === 'markdown' }));
    }
    const limit = sandbox.pageMaxChars;
    const cut = text.length > limit;
    log.info(`web.fetch ${host} ${fetched.status} ${fetched.data.length} bytes${fetched.truncated || cut ? ' (cut)' : ''}`);
    return {
      url: fetched.url, status: fetched.status, content_type: fetched.contentType, title, text: text.slice(0, limit),
      bytes: fetched.data.length, truncated: fetched.truncated || cut
    };
  }

  /** The site's robots.txt, read through the same checks; a site without one, or with one that cannot be read, allows all. */
  async function robots(start) {
    const robotsUrl = `${start.scheme}://${hostHeader(start)}/robots.txt`;
    let fetched;
    try {
      fetched = await fetch(robotsUrl);
    } catch (e) {
      log.info(`web.crawl robots.txt of ${start.host} not read (${e?.status ?? 'error'})`);
      return undefined;
    }
    if (fetched.status !== 200 || !(isTextType(fetched.contentType) || isHtmlType(fetched.contentType))) return undefined;
    return parseRobots(decodeBody(fetched));
  }

  /**
   * One page of a crawl, fetched after the crawl's delay: its text joins the pages, inside the page
   * limit and what is left of the crawl's budget, and its links join the queue while the depth
   * allows. A page that cannot be fetched or read is passed over. True when the budget is spent.
   */
  async function visitPage(crawl, current, depth) {
    if (crawl.visited && sandbox.crawlDelayMs) await new Promise((r) => setTimeout(r, sandbox.crawlDelayMs));
    let fetched;
    try {
      fetched = await fetch(current);
    } catch (e) {
      log.info(`web.crawl ${crawl.host} skipped a page (${e?.status ?? 'error'})`);
      return false;
    }
    crawl.visited += 1;
    if (fetched.status !== 200 || !(isHtmlType(fetched.contentType) || isTextType(fetched.contentType))) return false;
    const page = decodeBody(fetched);
    let title = '';
    let text = page;
    let links = [];
    if (isHtmlType(fetched.contentType)) ({ title, text, links } = htmlToText(page, fetched.url));
    if (text.length > sandbox.pageMaxChars) {
      text = text.slice(0, sandbox.pageMaxChars);
      crawl.truncated = true;
    }
    if (text.length > crawl.budget) {
      text = text.slice(0, crawl.budget);
      crawl.truncated = true;
    }
    crawl.budget -= text.length;
    crawl.pages.push({ url: fetched.url, title, text, bytes: fetched.data.length });
    if (crawl.budget <= 0) {
      crawl.truncated = true;
      return true;
    }
    if (depth >= crawl.maxDepth) return false;
    followLinks(links, depth, crawl);
    return false;
  }

  async function webCrawl(_headers, body) {
    const args = argumentsOf(body, WEB_CRAWL_ROW);
    const url = stringArg(args, 'url');
    const maxPages = integerArg(args, 'max_pages', { defaultValue: CRAWL_PAGES_DEFAULT, floor: 1, cap: sandbox.crawlMaxPages });
    const maxDepth = integerArg(args, 'max_depth', { defaultValue: CRAWL_DEPTH_DEFAULT, floor: 0, cap: CRAWL_DEPTH_CAP });
    let include = args.include;
    if (include !== undefined && include !== null && typeof include !== 'string') {
      throw new AppException(400, 'include must be a string');
    }
    const start = sandbox.checkUrl(url);
    const site = siteOf(readUrl(start.url));
    const rules = await robots(start);
    // the include is compared with a link's path, so it is put in the form a path is given
    if (typeof include === 'string') include = escaped(include);
    const crawl = {
      host: start.host, site, include, maxDepth, queue: [[start.url, 0]], seen: new Set([start.url]), pages: [],
      visited: 0, truncated: false, budget: crawlResultMaxChars
    };
    while (crawl.queue.length && crawl.pages.length < maxPages) {
      const [current, depth] = crawl.queue.shift();
      if (rules && !rules.canFetch(readUrl(current).target)) continue;
      const spent = await visitPage(crawl, current, depth);
      if (spent) break;
    }
    if (crawl.queue.length && crawl.pages.length >= maxPages) crawl.truncated = true;
    log.info(`web.crawl ${start.host} 200 ${crawl.pages.length} pages, ${crawl.visited} fetched${crawl.truncated ? ' (cut)' : ''}`);
    return { pages: crawl.pages, visited: crawl.visited, truncated: crawl.truncated };
  }

  return { sandbox, fetch, webFetch, webCrawl, close: async () => undefined };
}

// --- the knowledge graph, inside one database -------------------------------------------------------

/** The Bolt driver module, when installed, else undefined. */
export async function loadDriver() {
  try {
    const module = await import('neo4j-driver');
    return module.default ?? module;
  } catch {
    return undefined;
  }
}

/** The URI without its credential - what a log or a health report may show. */
export function graphAddress(uri) {
  try {
    const parsed = new URL(uri);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return String(uri).replace(/\/\/[^@/]*@/, '//');
  }
}

/**
 * The graph tools' sandbox from the configuration - undefined when tools.graph.uri is not set, so
 * the graph tools do not register; a URI without the driver stops the boot by name.
 */
export async function loadGraphSandbox({ log = defaultLog, driver = undefined } = {}) {
  const uri = setting(GRAPH_URI);
  if (uri === undefined) return undefined;
  const neo4j = driver ?? (await loadDriver());
  if (!neo4j) {
    throw new ToolsError(`${GRAPH_URI} is set but the Bolt driver is not installed - ${GRAPH_EXTRA}`);
  }
  const scheme = String(uri).split(':', 1)[0].toLowerCase();
  if (!scheme.startsWith('bolt') && !scheme.startsWith('neo4j')) {
    throw new ToolsError(`${GRAPH_URI} must be a Bolt URI (bolt://, bolt+s://, neo4j://, neo4j+s://), not ${maskUrl(String(uri))}`);
  }
  const username = setting(GRAPH_USERNAME);
  const password = setting(GRAPH_PASSWORD);
  const database = setting(GRAPH_DATABASE);
  return {
    uri: String(uri),
    address: graphAddress(String(uri)),
    database: database === undefined ? undefined : String(database),
    username: username === undefined ? undefined : String(username),
    password: password === undefined ? undefined : String(password),
    write: boolSetting(GRAPH_WRITE, false),
    delete: boolSetting(GRAPH_DELETE, false),
    maxRows: intSetting(GRAPH_MAX_ROWS, ROWS_DEFAULT, { cap: ROWS_CAP, log }),
    timeoutMs: intSetting(GRAPH_TIMEOUT_MS, DEFAULT_GRAPH_TIMEOUT_MS, { floor: MIN_WEB_TIMEOUT_MS, most: MAX_TIMER_MS, log }),
    ingestMaxNodes: intSetting(GRAPH_INGEST_MAX_NODES, DEFAULT_INGEST_MAX_NODES, { log }),
    neo4j
  };
}

/**
 * The real backend: the official driver, one connection pool for the process, every statement
 * inside a managed transaction with the configured timeout set server-side. A transaction's run
 * returns { columns, values, truncated, counters }.
 */
export function createBolt(sandbox) {
  const neo4j = sandbox.neo4j;
  const auth = sandbox.username ? neo4j.auth.basic(sandbox.username, sandbox.password ?? '') : undefined;
  const driver = neo4j.driver(sandbox.uri, auth, { connectionTimeout: sandbox.timeoutMs, disableLosslessIntegers: true });

  function wrap(tx) {
    return {
      async run(query, parameters = {}, { limit = undefined } = {}) {
        const result = tx.run(query, parameters);
        const columns = await result.keys();
        const { records, summary } = await result;
        const kept = limit === undefined ? records : records.slice(0, limit);
        const updates = summary.counters.updates();
        const counters = Object.fromEntries(COUNTER_NAMES.map((name) => [name, Number(updates[DRIVER_COUNTERS[name]] ?? 0)]));
        return { columns, values: kept.map((record) => columns.map((key) => record.get(key))), truncated: records.length > kept.length, counters };
      }
    };
  }

  return {
    sandbox,
    verify: () => driver.verifyConnectivity(),
    close: () => driver.close(),
    async execute(work, { write }) {
      const options = { defaultAccessMode: write ? neo4j.session.WRITE : neo4j.session.READ };
      if (sandbox.database) options.database = sandbox.database;
      const session = driver.session(options);
      try {
        const run = (tx) => work(wrap(tx));
        return write ? await session.executeWrite(run, { timeout: sandbox.timeoutMs }) : await session.executeRead(run, { timeout: sandbox.timeoutMs });
      } finally {
        await session.close();
      }
    }
  };
}

/**
 * The driver's failure as the tool's status: a client error (syntax, type, constraint, a write in a
 * read transaction) is a 400 carrying the database's code and message for the model; a transaction
 * that timed out a 408; an unreachable database or a refused credential a 503; the rest a 502 by type.
 */
export function graphError(error, { timeoutMs }) {
  if (error instanceof AppException) return error;
  const code = String(error?.code ?? '');
  const name = String(error?.name ?? 'Error');
  if (error?.name === 'AbortError' || code === 'ETIMEDOUT') {
    return new AppException(408, `the graph database did not answer within ${timeoutMs} ms`);
  }
  if (name === 'Neo4jError' || code.startsWith('Neo.')) {
    const message = String(error?.message ?? error);
    if (code.includes('TimedOut') || code.includes('Timeout')) {
      return new AppException(408, `the graph database did not answer within ${timeoutMs} ms (${code})`);
    }
    if (code.startsWith('Neo.ClientError.Security.')) {
      return new AppException(503, "the graph database refused this process's credential");
    }
    if (code.startsWith('Neo.TransientError.') || code === 'ServiceUnavailable' || code === 'SessionExpired'
      || code.startsWith('Neo.ClientError.Cluster.') || code.startsWith('Neo.ClientError.Database.DatabaseUnavailable')) {
      return new AppException(503, `the graph database is not available (${code})`);
    }
    if (code.startsWith('Neo.ClientError.')) {
      return new AppException(400, `${code}: ${message}`);
    }
    return new AppException(502, `the graph database failed (${code || name})`);
  }
  return new AppException(502, `the graph database failed (${name})`);
}

const TEMPORAL_TYPES = new Set(['Date', 'DateTime', 'LocalDateTime', 'Time', 'LocalTime', 'Duration']);

// the driver's 64-bit integer: a number when it is safe as one, else its digits
function renderInteger(value) {
  return typeof value.inSafeRange === 'function' && !value.inSafeRange() ? value.toString() : value.toNumber();
}

// a path: its nodes and relationships in order - its start node alone when it has no segment
function renderPath(value) {
  const rendered = [];
  value.segments.forEach((segment, index) => {
    if (index === 0) rendered.push(renderValue(segment.start));
    rendered.push(renderValue(segment.relationship), renderValue(segment.end));
  });
  return rendered.length ? rendered : [renderValue(value.start)];
}

// a point: its reference system and its coordinates, the third when it has one
function renderPoint(value) {
  const coordinates = [Number(value.x), Number(value.y)];
  if (value.z !== undefined && value.z !== null) coordinates.push(Number(value.z));
  return { srid: renderValue(value.srid), coordinates };
}

// an object, told by its fields: the driver's integer, a path, a relationship, a node, a point, a
// temporal value or a date - anything else is a map
function renderObject(value) {
  if (typeof value.toNumber === 'function' && 'low' in value && 'high' in value) return renderInteger(value);
  if (Array.isArray(value.segments) && 'start' in value && 'end' in value) return renderPath(value);
  if ('type' in value && 'startNodeElementId' in value && 'elementId' in value) {
    return {
      id: String(value.elementId), type: String(value.type), start: String(value.startNodeElementId), end: String(value.endNodeElementId),
      properties: renderProperties(value.properties)
    };
  }
  if (Array.isArray(value.labels) && 'elementId' in value) {
    return { id: String(value.elementId), labels: [...value.labels].map(String).sort(byCodeUnit), properties: renderProperties(value.properties) };
  }
  if ('srid' in value && 'x' in value && 'y' in value) return renderPoint(value);
  if (TEMPORAL_TYPES.has(value.constructor?.name)) return value.toString();
  if (value instanceof Date) return value.toISOString();
  return renderProperties(value);
}

/**
 * A driver value as JSON for the model: a node {id, labels, properties}, a relationship
 * {id, type, start, end, properties}, a path as the list of its nodes and relationships in order,
 * temporal and spatial values as text and {srid, coordinates}, bytes as base64, integers as numbers.
 */
export function renderValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (typeof value !== 'object') return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (Array.isArray(value)) return value.map(renderValue);
  return renderObject(value);
}

function renderProperties(properties) {
  return Object.fromEntries(Object.entries(properties ?? {}).map(([key, item]) => [String(key), renderValue(item)]));
}

/** The query with its string literals, quoted identifiers and comments blanked, so a clause scan never fires on a word inside a string. */
export function stripCypherLiterals(query) {
  return query.replace(CYPHER_LITERALS, ' ');
}

/** The first write clause a query carries, upper-cased, or undefined for a read. */
export function writeClause(query) {
  const match = WRITE_CLAUSES.exec(stripCypherLiterals(query));
  return match ? match[1].toUpperCase().replace(/\s+/g, ' ') : undefined;
}

export function deleteClause(query) {
  const match = DELETE_CLAUSES.exec(stripCypherLiterals(query));
  return match ? match[1].toUpperCase() : undefined;
}

function isScalar(value) {
  return value === null || value === undefined || ['boolean', 'number', 'string'].includes(typeof value);
}

// one property: a name that is an identifier and not the tool's own, a value that is a scalar or a list of scalars
function checkProperty(name, item, where) {
  if (!PROPERTY_NAME.test(name)) {
    throw new AppException(400, `${where}.properties has a name that is not an identifier: ${JSON.stringify(name)}`);
  }
  if (name === 'key' || name === 'source') {
    throw new AppException(400, `${where}.properties must not set ${name} - the tool writes it`);
  }
  if (Array.isArray(item)) {
    if (!item.every((element) => isScalar(element) && element !== null && element !== undefined)) {
      throw new AppException(400, `${where}.properties.${name} must be a list of scalars`);
    }
  } else if (!isScalar(item)) {
    throw new AppException(400, `${where}.properties.${name} must be a scalar or a list of scalars`);
  }
}

/** The properties of a node or a relationship to ingest: names that are identifiers, values that are scalars or lists of scalars; key and source are the tool's. */
function propertiesOf(value, where) {
  if (value === undefined || value === null) return {};
  if (!isMap(value)) {
    throw new AppException(400, `${where}.properties must be a map`);
  }
  const checked = [];
  for (const [name, item] of Object.entries(value)) {
    checkProperty(name, item, where);
    if (item !== null && item !== undefined) checked.push([name, item]);
  }
  // made of its entries, so a property named __proto__ is one of them like any other
  return Object.fromEntries(checked);
}

function keyOf(value, where) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppException(400, `${where} must be a non-empty string`);
  }
  if (value.length > KEY_MAX_CHARS) {
    throw new AppException(400, `${where} is longer than ${KEY_MAX_CHARS} characters`);
  }
  return value;
}

function identifierOf(value, where) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new AppException(400, `${where} must be an identifier - letters, digits and underscore, starting with a letter`);
  }
  return value;
}

// one node of an ingest, checked and put under its label; a key names one node of a call
function planNode(node, index, byLabel, seen) {
  const where = `nodes[${index}]`;
  if (!isMap(node)) {
    throw new AppException(400, `${where} must be a map`);
  }
  const unknown = Object.keys(node).filter((k) => !['key', 'label', 'properties'].includes(k)).sort(byCodeUnit);
  if (unknown.length) {
    throw new AppException(400, `${where} does not take ${unknown.join(', ')} - a node has key, label and properties`);
  }
  const key = keyOf(node.key, `${where}.key`);
  const label = identifierOf(node.label, `${where}.label`);
  if (seen.has(key)) {
    throw new AppException(400, `${where}.key ${JSON.stringify(key)} appears twice in this call`);
  }
  seen.add(key);
  if (!byLabel.has(label)) byLabel.set(label, []);
  byLabel.get(label).push({ key, properties: propertiesOf(node.properties, where) });
}

// one relationship of an ingest, checked and put under its type
function planRelationship(relationship, index, byType) {
  const where = `relationships[${index}]`;
  if (!isMap(relationship)) {
    throw new AppException(400, `${where} must be a map`);
  }
  const unknown = Object.keys(relationship).filter((k) => !['from', 'to', 'type', 'properties'].includes(k)).sort(byCodeUnit);
  if (unknown.length) {
    throw new AppException(400, `${where} does not take ${unknown.join(', ')} - a relationship has from, to, type and properties`);
  }
  const row = {
    from: keyOf(relationship.from, `${where}.from`),
    to: keyOf(relationship.to, `${where}.to`),
    properties: propertiesOf(relationship.properties, where)
  };
  const type = identifierOf(relationship.type, `${where}.type`);
  if (!byType.has(type)) byType.set(type, []);
  byType.get(type).push(row);
}

// the keys the relationships start and end at, each once, in the order they appear
function endpointKeysOf(byType) {
  const endpointKeys = [];
  for (const rows of byType.values()) {
    for (const row of rows) {
      for (const key of [row.from, row.to]) {
        if (!endpointKeys.includes(key)) endpointKeys.push(key);
      }
    }
  }
  return endpointKeys;
}

/**
 * Validate an ingest and group it: labels and types must be identifiers, keys non-empty strings,
 * properties scalars or lists of scalars, the counts inside the caps. Returns { nodes (by label),
 * relationships (by type), source, nodeCount, relationshipCount, endpointKeys }.
 */
export function planIngest(args, { maxNodes }) {
  const nodes = args.nodes ?? [];
  const relationships = args.relationships ?? [];
  const source = args.source ?? undefined;
  if (!Array.isArray(nodes) || !Array.isArray(relationships)) {
    throw new AppException(400, 'nodes and relationships must be arrays');
  }
  if (source !== undefined && source !== null && typeof source !== 'string') {
    throw new AppException(400, 'source must be a string');
  }
  if (!nodes.length && !relationships.length) {
    throw new AppException(400, 'nothing to ingest - give nodes, relationships or both');
  }
  if (nodes.length > maxNodes) {
    throw new AppException(400, `${nodes.length} nodes is over the limit of ${maxNodes} per call (${GRAPH_INGEST_MAX_NODES}) - ingest in batches`);
  }
  if (relationships.length > maxNodes * INGEST_RELATIONSHIPS_PER_NODE) {
    throw new AppException(400, `${relationships.length} relationships is over the limit of ${maxNodes * INGEST_RELATIONSHIPS_PER_NODE} per call - ingest in batches`);
  }
  const byLabel = new Map();
  const seen = new Set();
  nodes.forEach((node, index) => planNode(node, index, byLabel, seen));
  const byType = new Map();
  relationships.forEach((relationship, index) => planRelationship(relationship, index, byType));
  const endpointKeys = endpointKeysOf(byType);
  return { nodes: byLabel, relationships: byType, source: source ?? undefined, nodeCount: nodes.length, relationshipCount: relationships.length, endpointKeys };
}

/**
 * The parameterized statements of an ingest, nodes first, then the relationships - one UNWIND ... MERGE
 * per label and per type, every value a parameter, source stamped. Every node is matched through the
 * ingest label, so the database finds it by the index on its key: a match on key without a label reads
 * every node of the database.
 */
export function ingestStatements(plan) {
  const statements = [];
  let stamp = plan.source !== undefined ? ', n.source = $source' : '';
  for (const [label, rows] of plan.nodes) {
    statements.push([
      `UNWIND $rows AS row MERGE (n:\`${INGEST_LABEL}\`:\`${label}\` {key: row.key}) SET n += row.properties${stamp}`,
      { rows, source: plan.source ?? null }
    ]);
  }
  stamp = plan.source !== undefined ? ', r.source = $source' : '';
  for (const [type, rows] of plan.relationships) {
    statements.push([
      `UNWIND $rows AS row MATCH (a:\`${INGEST_LABEL}\` {key: row.from}) MATCH (b:\`${INGEST_LABEL}\` {key: row.to}) `
        + `MERGE (a)-[r:\`${type}\`]->(b) SET r += row.properties${stamp}`,
      { rows, source: plan.source ?? null }
    ]);
  }
  return statements;
}

export const ENDPOINTS_QUERY = `UNWIND $keys AS key OPTIONAL MATCH (n:\`${INGEST_LABEL}\` {key: key}) WITH key, n WHERE n IS NULL RETURN key`;

// what prepares a graph for the ingest, once: is the constraint there; if not, the nodes written
// before the label existed take it, then the constraint is made. Neo4j's commands; a database that
// does not take them is matched by the label and left to its own index.
export const INGEST_CONSTRAINT_QUERY = `SHOW CONSTRAINTS YIELD name WHERE name = '${INGEST_CONSTRAINT}' RETURN name`;
export const INGEST_LABEL_STATEMENT = `MATCH (n) WHERE n.key IS NOT NULL AND NOT n:\`${INGEST_LABEL}\` SET n:\`${INGEST_LABEL}\``;
export const INGEST_CONSTRAINT_STATEMENT = `CREATE CONSTRAINT \`${INGEST_CONSTRAINT}\` IF NOT EXISTS FOR (n:\`${INGEST_LABEL}\`) REQUIRE n.key IS UNIQUE`;
export const INGEST_DUPLICATES_QUERY = `MATCH (n:\`${INGEST_LABEL}\`) WITH n.key AS key, count(*) AS nodes WHERE nodes > 1 RETURN key, nodes`;

/** A database that speaks Bolt and refuses a Neo4j command as unknown: its error code is not one of Neo4j's, or it is Neo4j's syntax error (an older server). */
function otherDialect(error) {
  const code = String(error?.code ?? '');
  return code.includes('.ClientError.') && (!code.startsWith('Neo.') || code.includes('SyntaxError'));
}

// the schema procedures: Neo4j's, then Memgraph's under the same column names
export const NODE_PROPERTIES_QUERIES = [
  'CALL db.schema.nodeTypeProperties() YIELD nodeLabels, propertyName, propertyTypes RETURN nodeLabels, propertyName, propertyTypes',
  'CALL schema.node_type_properties() YIELD nodeLabels, propertyName, propertyTypes RETURN nodeLabels, propertyName, propertyTypes'
];
export const RELATIONSHIP_PROPERTIES_QUERIES = [
  'CALL db.schema.relTypeProperties() YIELD relType, propertyName, propertyTypes RETURN relType, propertyName, propertyTypes',
  'CALL schema.rel_type_properties() YIELD relType, propertyName, propertyTypes RETURN relType, propertyName, propertyTypes'
];
export const LABEL_COUNTS_QUERY = 'MATCH (n) UNWIND labels(n) AS label RETURN label, count(*) AS count';
export const RELATIONSHIP_COUNTS_QUERY = 'MATCH (a)-[r]->(b) RETURN type(r) AS type, labels(a) AS from, labels(b) AS to, count(*) AS count';

function relationshipTypeName(value) {
  return String(value).replace(/^:+/, '').replace(/^`|`$/g, '');
}

/** The rows of the first procedure the database knows; a procedure the database lacks is tried as the next one, any other failure is raised. */
async function firstAvailable(tx, queries) {
  let failure;
  for (const query of queries) {
    try {
      return await tx.run(query); // NOSONAR - sequential: the next procedure is tried only when this one is missing
    } catch (e) {
      const text = String(e?.message ?? e).toLowerCase();
      const code = String(e?.code ?? '');
      const missing = code.includes('ProcedureNotFound') || (text.includes('procedure')
        && ['no procedure', 'not found', 'no such', 'unknown', 'exist', 'not registered'].some((hint) => text.includes(hint)));
      if (missing) {
        failure = e;
        continue;
      }
      throw e;
    }
  }
  throw failure;
}

// the schema, folded from the rows of its four queries into the labels and the relationship types
// by name. The schema is the domain's: the ingest label is on every node and says nothing about it.

function countLabels(labels, rows) {
  for (const [label, count] of rows) {
    if (label === INGEST_LABEL) continue;
    labels.set(String(label), { label: String(label), count: Number(renderValue(count)), properties: [] });
  }
}

// a label's entry - one without a count when the graph holds no node of it
function labelEntry(labels, label) {
  if (!labels.has(String(label))) labels.set(String(label), { label: String(label), count: 0, properties: [] });
  return labels.get(String(label));
}

function schemaProperty(name, types) {
  return { name: String(name), types: (types ?? []).map(String) };
}

function addNodeProperties(labels, rows) {
  for (const [nodeLabels, name, types] of rows) {
    for (const label of nodeLabels ?? []) {
      if (label === INGEST_LABEL) continue;
      const entry = labelEntry(labels, label);
      if (name !== null && name !== undefined) entry.properties.push(schemaProperty(name, types));
    }
  }
}

function kindEntry(kinds, type) {
  if (!kinds.has(type)) kinds.set(type, { type, count: 0, from: [], to: [], properties: [] });
  return kinds.get(type);
}

// the labels at one end of a relationship type, each once
function addEndLabels(known, labels) {
  for (const label of labels ?? []) {
    if (label !== INGEST_LABEL && !known.includes(String(label))) known.push(String(label));
  }
}

function countRelationships(kinds, rows) {
  for (const [type, fromLabels, toLabels, count] of rows) {
    const entry = kindEntry(kinds, String(type));
    entry.count += Number(renderValue(count));
    addEndLabels(entry.from, fromLabels);
    addEndLabels(entry.to, toLabels);
  }
}

function addRelationshipProperties(kinds, rows) {
  for (const [type, name, types] of rows) {
    const entry = kindEntry(kinds, relationshipTypeName(type));
    if (name !== null && name !== undefined) entry.properties.push(schemaProperty(name, types));
  }
}

// the schema as the tool returns it: everything in the order of its name
function sortedSchema(labels, kinds) {
  for (const entry of labels.values()) entry.properties.sort((a, b) => byCodeUnit(a.name, b.name));
  for (const entry of kinds.values()) {
    entry.properties.sort((a, b) => byCodeUnit(a.name, b.name));
    entry.from.sort(byCodeUnit);
    entry.to.sort(byCodeUnit);
  }
  return {
    labels: [...labels.keys()].sort(byCodeUnit).map((name) => labels.get(name)),
    relationship_types: [...kinds.keys()].sort(byCodeUnit).map((name) => kinds.get(name))
  };
}

/** The four knowledge-graph tools over one database; the backend is the driver, or a fake in the tests. */
export function createGraphTools(sandbox, { backend = undefined, log = defaultLog } = {}) {
  const live = backend ?? createBolt(sandbox);

  function failed(e) {
    const error = graphError(e, { timeoutMs: sandbox.timeoutMs });
    if (error.status >= 500 || error.status === 408) {
      log.warn(`graph tool failed - ${e?.name ?? 'Error'} (${error.status})`);
    }
    return error;
  }

  async function run(work, { write }) {
    try {
      return await live.execute(work, { write });
    } catch (e) {
      throw failed(e);
    }
  }

  let ingestPrepared = false;
  let preparing = null;

  /** Before the first ingest of this process: the graph has the constraint, or gets it. A failure leaves the graph unprepared, so the next ingest tries again. */
  async function prepareIngest() {
    if (ingestPrepared) return;
    preparing ??= ensureIngestConstraint().then(() => { ingestPrepared = true; }).finally(() => { preparing = null; });
    await preparing;
  }

  async function ensureIngestConstraint() {
    let constraint;
    try {
      constraint = await live.execute(async (tx) => (await tx.run(INGEST_CONSTRAINT_QUERY, {}, { limit: 1 })).values.length > 0, { write: false });
    } catch (e) {
      if (!otherDialect(e)) throw failed(e);
      constraint = null;
    }
    if (constraint) return;
    // the nodes of a graph written before the label existed: without it a merge would not find
    // them and would write each a second time
    let labelled;
    try {
      labelled = await run(async (tx) => Number((await tx.run(INGEST_LABEL_STATEMENT)).counters?.labels_added ?? 0), { write: true });
    } catch (e) {
      if (e.status !== 408) throw e;
      throw new AppException(408, `labelling the nodes written before the label ${INGEST_LABEL} existed did not finish within ${sandbox.timeoutMs} ms and nothing was ingested - `
        + `an administrator runs it once, in batches on a large graph: ${INGEST_LABEL_STATEMENT}`);
    }
    if (constraint === null) {
      log.warn(`graph.ingest - this database does not take Neo4j's constraint commands: nodes are matched by the label ${INGEST_LABEL}, and the index on its key is the installation's to create`);
      return;
    }
    try {
      await live.execute(async (tx) => { await tx.run(INGEST_CONSTRAINT_STATEMENT); }, { write: true });
    } catch (e) {
      const code = String(e?.code ?? '');
      if (code.includes('ConstraintCreationFailed')) {
        throw new AppException(409, `the graph holds a key on more than one node, so the uniqueness constraint on (:${INGEST_LABEL} {key}) cannot be created and nothing was ingested - `
          + `list them with: ${INGEST_DUPLICATES_QUERY}`);
      }
      if (code.includes('.Security.')) {
        throw new AppException(503, `this process may not create the constraint the ingest needs - an administrator runs it once: ${INGEST_CONSTRAINT_STATEMENT}`);
      }
      throw failed(e);
    }
    log.info(`graph.ingest prepared the graph - ${labelled} node(s) took the label ${INGEST_LABEL}, constraint ${INGEST_CONSTRAINT} created`);
  }

  function parametersOf(args) {
    const parameters = args.parameters;
    if (parameters === undefined || parameters === null) return {};
    if (!isMap(parameters)) {
      throw new AppException(400, 'parameters must be a map of names to values');
    }
    return { ...parameters };
  }

  const renderRows = (rows) => rows.values.map((row) => row.map(renderValue));

  async function schema(_headers, body) {
    argumentsOf(body, GRAPH_SCHEMA_ROW);
    const result = await run(async (tx) => {
      const labels = new Map();
      countLabels(labels, (await tx.run(LABEL_COUNTS_QUERY)).values);
      addNodeProperties(labels, (await firstAvailable(tx, NODE_PROPERTIES_QUERIES)).values);
      const kinds = new Map();
      countRelationships(kinds, (await tx.run(RELATIONSHIP_COUNTS_QUERY)).values);
      addRelationshipProperties(kinds, (await firstAvailable(tx, RELATIONSHIP_PROPERTIES_QUERIES)).values);
      return sortedSchema(labels, kinds);
    }, { write: false });
    log.info(`graph.schema 200 ${result.labels.length} labels, ${result.relationship_types.length} relationship types`);
    return result;
  }

  async function query(_headers, body) {
    const args = argumentsOf(body, GRAPH_QUERY_ROW);
    const text = stringArg(args, 'query').trim();
    if (!text) {
      throw new AppException(400, 'query must not be empty');
    }
    const parameters = parametersOf(args);
    const clause = writeClause(text);
    if (clause !== undefined) {
      throw new AppException(400, `query carries ${clause}, a write clause - graph_query is read-only; graph_write or graph_ingest writes`);
    }
    const rows = await run((tx) => tx.run(text, parameters, { limit: sandbox.maxRows }), { write: false });
    log.info(`graph.query 200 ${rows.values.length} rows${rows.truncated ? ' (cut)' : ''}`);
    return { columns: rows.columns, rows: renderRows(rows), truncated: rows.truncated };
  }

  async function write(_headers, body) {
    const args = argumentsOf(body, GRAPH_WRITE_ROW);
    const text = stringArg(args, 'query').trim();
    if (!text) {
      throw new AppException(400, 'query must not be empty');
    }
    const parameters = parametersOf(args);
    if (!sandbox.delete) {
      const clause = deleteClause(text);
      if (clause !== undefined) {
        throw new AppException(400, `query carries ${clause} - deletion is not allowed on this graph (${GRAPH_DELETE})`);
      }
    }
    const rows = await run((tx) => tx.run(text, parameters, { limit: sandbox.maxRows }), { write: true });
    const counters = Object.fromEntries(COUNTER_NAMES.map((name) => [name, Number(rows.counters?.[name] ?? 0)]));
    const changed = Object.entries(counters).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(', ');
    log.info(`graph.write 200 ${changed || 'no change'}`);
    return { counters, columns: rows.columns, rows: renderRows(rows), truncated: rows.truncated };
  }

  async function ingest(_headers, body) {
    const args = argumentsOf(body, GRAPH_INGEST_ROW);
    const plan = planIngest(args, { maxNodes: sandbox.ingestMaxNodes });
    const statements = ingestStatements(plan);
    const nodeStatements = plan.nodes.size;
    await prepareIngest();
    const result = await run(async (tx) => {
      for (const [statement, parameters] of statements.slice(0, nodeStatements)) {
        await tx.run(statement, parameters); // NOSONAR - sequential: one transaction runs its statements in order
      }
      if (plan.endpointKeys.length) {
        const missing = await tx.run(ENDPOINTS_QUERY, { keys: plan.endpointKeys }, { limit: 20 });
        if (missing.values.length) {
          throw new AppException(400, `relationship endpoints not found in the graph or in this call: ${missing.values.map((row) => String(row[0])).join(', ')}`);
        }
      }
      for (const [statement, parameters] of statements.slice(nodeStatements)) {
        await tx.run(statement, parameters); // NOSONAR - sequential: one transaction runs its statements in order
      }
      return { nodes: plan.nodeCount, relationships: plan.relationshipCount };
    }, { write: true });
    log.info(`graph.ingest 200 ${result.nodes} nodes, ${result.relationships} relationships`);
    return result;
  }

  return { sandbox, backend: live, schema, query, write, ingest, close: () => live.close?.() };
}

// --- the clock ----------------------------------------------------------------------------------

export async function timeNow(_headers, body) {
  const args = argumentsOf(body, TIME_NOW_ROW);
  let name = stringArg(args, 'timezone', { defaultValue: 'UTC' }).trim() || 'UTC';
  const now = new Date();
  if (name.toUpperCase() === 'UTC') name = 'UTC';
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: name, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      second: '2-digit', weekday: 'long', timeZoneName: 'longOffset'
    }).formatToParts(now);
  } catch {
    throw new AppException(400, `${name} is not a time zone - an IANA name such as Europe/Berlin`);
  }
  const part = (type) => parts.find((p) => p.type === type)?.value ?? '';
  const offsetText = part('timeZoneName');
  const offset = offsetText === 'GMT' ? '+00:00' : offsetText.replace(/^GMT/, '').replace(/^([+-]\d{2})$/, '$1:00');
  return {
    utc: isoUtc(now),
    local: `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}${offset}`,
    timezone: name,
    offset,
    weekday: part('weekday'),
    epoch_ms: now.getTime()
  };
}

// --- the application: register what is configured, before the host listens -------------------

// whether a group of tools registers under the current configuration, and why not - what describe prints

async function fileToolsState(log) {
  try {
    const files = await loadFileSandbox({ log });
    return files ? `registers (workspace ${files.root})` : `NOT registered (${FILE_ROOT} is not set)`;
  } catch (e) {
    return `NOT registered (${e.message})`;
  }
}

function webToolsState(log) {
  try {
    const web = loadWebSandbox({ log });
    return web ? `registers (${web.rules.length} allowed site pattern(s))` : `NOT registered (${WEB_ALLOW} is empty)`;
  } catch (e) {
    return `NOT registered (${e.message})`;
  }
}

// the graph tools are two groups: the two that read, and the two that write behind their gate
async function graphToolsStates(log, driver) {
  try {
    const graph = await loadGraphSandbox({ log, driver });
    if (!graph) {
      const unset = `NOT registered (${GRAPH_URI} is not set)`;
      return { readState: unset, writeState: unset };
    }
    const readState = `registers (${graph.address})`;
    return { readState, writeState: graph.write ? readState : `NOT registered (${GRAPH_WRITE} is false)` };
  } catch (e) {
    const refused = `NOT registered (${e.message})`;
    return { readState: refused, writeState: refused };
  }
}

function clockState() {
  try {
    return boolSetting(TIME_ENABLED, true) ? 'registers' : `NOT registered (${TIME_ENABLED} is false)`;
  } catch (e) {
    return `NOT registered (${e.message})`;
  }
}

/**
 * The built-in tools of a process, wired to their dependencies: registry the function registry the
 * tools register with, log the logger, out(line) prints describe's output, and the libraries and
 * backends a test injects. Tests create fresh instances.
 */
export function createAgentTools({
  registry = defaultRegistry,
  log = defaultLog,
  out = (line) => console.log(line),
  documents = undefined,
  driver = undefined,
  graphBackend = undefined
} = {}) {
  const state = { files: undefined, web: undefined, graph: undefined, registered: [] };

  function register(route, handler) {
    registry.register(route, handler, { instances: INSTANCES });
    state.registered.push(route);
  }

  async function shutdown() {
    if (state.web) await state.web.close();
    if (state.graph) await state.graph.close();
  }

  /** The file tools, when a workspace is configured; file.extract only with the documents libraries. */
  async function registerFiles() {
    const fileSandbox = await loadFileSandbox({ log });
    if (!fileSandbox) {
      log.info(`File tools not registered - ${FILE_ROOT} is not set`);
      return;
    }
    const libraries = documents ?? (await loadDocuments());
    state.files = createFileTools(fileSandbox, { log, documents: libraries });
    for (const [route, handler] of [['file.read', state.files.read], ['file.write', state.files.write],
      ['file.list', state.files.list], ['file.search', state.files.search]]) {
      register(route, handler);
    }
    if (libraries) {
      register('file.extract', state.files.extract);
    } else {
      log.info(`file.extract not registered - ${DOCUMENTS_EXTRA}`);
    }
    log.info(`File tools registered - workspace ${fileSandbox.root}`);
  }

  /** The web tools, when sites are allowed. */
  function registerWeb() {
    const webSandbox = loadWebSandbox({ log });
    if (!webSandbox) {
      log.info(`Web tools not registered - ${WEB_ALLOW} is empty`);
      return;
    }
    state.web = createWebTools(webSandbox, { log });
    register('web.fetch', state.web.webFetch);
    register('web.crawl', state.web.webCrawl);
    log.info(`Web tools registered - ${webSandbox.rules.length} allowed site pattern(s)${webSandbox.allowPrivate ? ', private addresses allowed' : ''}`);
  }

  /** The graph tools, when a database is configured - the two that write only behind their gate; a database that does not answer yet is logged, not fatal. */
  async function registerGraph() {
    const graphSandbox = await loadGraphSandbox({ log, driver });
    if (!graphSandbox) {
      log.info(`Graph tools not registered - ${GRAPH_URI} is not set`);
      return;
    }
    state.graph = createGraphTools(graphSandbox, { log, backend: graphBackend ? graphBackend(graphSandbox) : undefined });
    register('graph.schema', state.graph.schema);
    register('graph.query', state.graph.query);
    if (graphSandbox.write) {
      register('graph.write', state.graph.write);
      register('graph.ingest', state.graph.ingest);
    } else {
      log.info(`graph.write and graph.ingest not registered - ${GRAPH_WRITE} is false`);
    }
    try {
      await state.graph.backend.verify();
      log.info(`Graph tools registered - ${graphSandbox.address}${graphSandbox.write ? ', writes allowed' : ''}${graphSandbox.delete ? ', deletion allowed' : ''}`);
    } catch (e) {
      log.warn(`Graph tools registered - ${graphSandbox.address} does not answer yet (${e?.name ?? 'Error'}); calls fail until it does`);
    }
  }

  /** The clock, unless it is switched off. */
  function registerClock() {
    if (boolSetting(TIME_ENABLED, true)) {
      register('time.now', timeNow);
    } else {
      log.info(`time.now not registered - ${TIME_ENABLED} is false`);
    }
  }

  /** Read the sandboxes and register the tools - before the host listens; a configuration failure stops the application by name. */
  async function boot() {
    try {
      await registerFiles();
      registerWeb();
      await registerGraph();
      registerClock();
      log.info(`Built-in tools ready - ${state.registered.join(', ') || 'none registered'}`);
    } catch (e) {
      if (e instanceof ToolsError) {
        log.error(`Built-in tools cannot start - ${e.message}`);
        await shutdown();
        throw new ToolsError(`Built-in tools cannot start - ${e.message}`);
      }
      throw e;
    }
  }

  /** Health check speaking the engines' interface contract (type=info / type=health): which tools are registered and the sandboxes they run in. */
  async function health(headers) {
    if (headers?.type === 'info') {
      return {
        service: 'agent.tools',
        href: 'http://127.0.0.1',
        tools: [...state.registered],
        workspace: state.files ? state.files.root : null,
        allowed_sites: state.web ? state.web.sandbox.rules.map(ruleText) : [],
        graph: state.graph ? state.graph.sandbox.address : null
      };
    }
    return 'agent.tools is running fine';
  }

  /** For each route, whether it registers under the current configuration, and why not. */
  async function states() {
    const fileState = await fileToolsState(log);
    const webState = webToolsState(log);
    const { readState, writeState } = await graphToolsStates(log, driver);
    const timeState = clockState();
    let extractState = fileState;
    if (fileState.startsWith('registers') && !(documents ?? (await loadDocuments()))) {
      extractState = `NOT registered (${DOCUMENTS_EXTRA})`;
    }
    const result = new Map();
    for (const route of ROW_BY_ROUTE.keys()) {
      const group = route.split('.', 1)[0];
      if (route === 'file.extract') result.set(route, extractState);
      else if (route === 'graph.write' || route === 'graph.ingest') result.set(route, writeState);
      else if (group === 'graph') result.set(route, readState);
      else result.set(route, { file: fileState, web: webState, time: timeState }[group]);
    }
    return result;
  }

  /** Print every catalog row (or the ones named, by name or route) as the JSON a catalog node takes, each with whether it registers under the current configuration. */
  async function describe(names, err = (line) => console.error(line)) {
    const wanted = ROWS.filter((row) => !names.length || names.includes(row.name) || names.includes(row.route));
    const known = new Set([...ROWS.map((r) => r.name), ...ROW_BY_ROUTE.keys()]);
    const missing = names.filter((n) => !known.has(n)).sort(byCodeUnit);
    if (missing.length) {
      err(`Unknown tool(s): ${missing.join(', ')} - the tools are ${ROWS.map((r) => r.name).join(', ')}`);
      return 1;
    }
    const current = await states();
    out(`# ${wanted.length} built-in tool(s) - the catalog rows a graph copies, and what registers here`);
    for (const row of wanted) {
      out(`\n## ${row.route} (${row.name}) - ${current.get(row.route)}`);
      out(rowJson(row).trimEnd());
    }
    return 0;
  }

  return { boot, shutdown, health, describe, states, state, get registered() { return state.registered; } };
}

const agentTools = createAgentTools();
preload('tools.health', { instances: 5, isPrivate: true }, agentTools.health);

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  // -Dkey=value arguments belong to the configuration, which reads them from process.argv itself
  const words = process.argv.slice(2).filter((a) => !a.startsWith('-D'));
  loadConfig(undefined, HERE);
  if (words[0] === 'describe') {
    process.exitCode = await agentTools.describe(words.slice(1));
  } else {
    platform.onStartup(agentTools.boot);
    platform.onCleanup(agentTools.shutdown);
    await platform.run();
  }
} else {
  // loaded by mercury-serve: the tools register inside the serving loop, before the host listens
  platform.onStartup(agentTools.boot);
  platform.onCleanup(agentTools.shutdown);
}

/** A test hook: the crawl's text budget (the module constant, until this is called) may be lowered to prove the cut. */
export function setCrawlResultMaxChars(value) {
  crawlResultMaxChars = value;
}

/** A test hook: the scan bound of a walk (the module constant, until this is called) may be lowered to prove the cut. */
export function setScanLimit(value) {
  scanLimit = value;
}
