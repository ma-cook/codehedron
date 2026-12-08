# Faerie Markdown Syntax Guide

## Purpose

Faerie (formerly Merfolk) is a 3D relational diagram language used to represent codebase architecture. Faerie markdown is parsed by the 3D AST generator and rendered as interactive 3D diagrams in CodeHedron/Hoverchart. This guide covers the full syntax and the current runtime capabilities.

## Current naming / compatibility

- **Name:** "Merfolk" has been renamed to **Faerie**. Code identifiers referenced by this guide (extractor, merge utilities, 2D renderers) now use `faerie` naming. Two data-compatibility exceptions remain: the persisted `merfolkData` metadata field on objects, and legacy `merfolk:diagram` ContentStore keys from older sessions — the latter are migrated to `faerie:diagram` automatically on load.
- **Fence (current runtime):** parser/scanner/layout workers match fenced code blocks starting with ```faerie (optional title: ```faerie "Title"). The legacy ```merfolk fence is still accepted so previously saved markdown keeps parsing.
- **Scanner output:** repository/runtime scan output is emitted as a ```faerie code block.
- **Diagram storage/index key (current runtime):** the full diagram is stored/indexed as `faerie:diagram` (tagged `architecture`, `faerie`, `diagram`).
- **Dedicated extractor:** `src/services/faerieExtractor.js` extracts ```faerie and legacy ```merfolk blocks from text.

## Current capabilities (runtime)

- **Parsing/validation:** `MarkdownProcessor` extracts ```faerie blocks, validates syntax, and builds graphs (`src/lib/3d-ast/utils/markdown-processor.ts`, `parser/mermaid-parser.ts`, `parser/ast-builder.ts`).
- **Node/edge model:** typed nodes + typed connections + flow paths + metadata/properties; duplicate node IDs are skipped with a warning; unknown connection targets produce validation warnings (non-fatal).
- **Layout/render pipeline:** `MarkdownDiagramService` parses diagrams, computes layout (worker when available, main-thread fallback), creates/updates 3D objects, creates connections, hydrates `diagramStore` for the 2D view, and persists connections/objects (`src/services/markdownDiagram/*`).
- **2D/3D cross-reference:** diagram store keeps graphs, hierarchy, connection tags, and node-to-object ID map; 2D node/edge types include faerie/faerieContainer renderers.
- **Rescan merge:** `mergeFaerieMarkdown` dedupes existing node IDs, filters duplicate new nodes, and appends only new additions under a `%% === Rescan Additions ===` section (`src/shared/faerieMerge.js`).
- **Content indexing for LLM:** full diagram is upserted into ContentStore as `faerie:diagram` (chunked/indexed) and scene nodes as `scene:<nodeId>` entries (`src/workers/contentStoreWorker.js`).
- **LLM retrieval:** `architecture-map` skill reads `faerie:diagram` (truncated excerpt injected into prompt context); chat/scan flows can wrap/ingest Faerie blocks.

---

## Diagram Declaration

Optionally declare a diagram with a title at the top of the Faerie block:

```faerie
graph3d "My Application Architecture"
```

or equivalently:

```faerie
ast3d "My Application Architecture"
```

You can also use standalone `title:` and `description:` lines:

```faerie
title: "My Application Architecture"
description: "Full system overview including services and data stores"
```

---

## Comments

Two comment styles are supported:

```faerie
%% This is a comment or section header
// This is also a comment
```

Comments are ignored by the parser and can appear anywhere in the diagram.

---

## Node Types

Nodes are declared with an identifier and a bracket style that determines its type and 3D geometry.

### Bracket Styles

| Syntax | Geometry | Use Case |
| --- | --- | --- |
| `A{Type: name}` | Dodecahedron | Components (default container type) |
| `B[Type: name]` | Cube | Functions, hooks, classes, interfaces, variables, constants |
| `C[[Type: name]]` | Cube | Stores, data models |
| `D((Type: name))` | Tetrahedron | Services, external APIs |
| `E<Type: name>` | Cube | Libraries, datapaths |
| `U~Person: name~` | Sphere | People, actors, roles |

The label inside the brackets uses the format `Type: Display Name` where `Type` determines the node's semantic role.

### Node Type Keywords

| Keyword(s) | Alias | Type | Color | Use Case |
| --- | --- | --- | --- | --- |
| `Component` | `comp` | Component | `#2196F3` | UI components, modules |
| `Function` | `func` | Function | `#4CAF50` | Functions, methods |
| `Hook` | — | Hook | `#E91E63` | React hooks, custom hooks |
| `Store` | — | Store | `#9C27B0` | Databases, data stores, state |
| `Service` | `svc` | Service | `#FF9800` | External services, APIs |
| `Library` | `lib` | Library | `#00BCD4` | External libraries, packages |
| `Module` | `mod` | Module | `#9C27B0` | Modules, boundaries |
| `Class` | — | Class | `#F44336` | Classes, data models |
| `Interface` | `iface` | Interface | `#00BCD4` | TypeScript interfaces, contracts |
| `Variable` | `var` | Variable | `#FFEB3B` | Variables, configuration values |
| `Constant` | `const` | Constant | `#795548` | Constants, enums |
| `Datapath` | `data` | Datapath | `#FF9800` | Data pipelines (no 3D object rendered) |
| `Endpoint` | `route` | Function | `#4CAF50` | API endpoints, routes |
| `Guard` | `middleware` | Function | `#4CAF50` | Auth guards, middleware |
| `Boundary` | — | Boundary | `#E0E0E0` | System/domain boundary (no object; encloses members) |
| `Person` | `actor` | Person | `#FFC107` | People, actors, roles |
| `Junction` | — | Junction | `#888888` | Merge/branch points (small cube) |
| `Model` | — | Store | `#9C27B0` | Database models, schemas |

Any unrecognized type keyword defaults to `Component` (dodecahedron).

### Node ID Rules

Node IDs may contain: `A-Z`, `a-z`, `0-9`, `_`, `/`, `.`, `-`

The `@` character is **reserved** as the face separator and cannot appear in node IDs. The scanner replaces leading `@` with `_` for npm scoped packages (e.g. `@scope/package` → `_scope/package`).

```faerie
%% Package-style IDs
firebase-admin/app[Function: init]
eslint-plugin-react[Library: React Plugin]

%% Scoped package (scanner output)
_scope/package[Function: handler]
```

---

## Connection Types

| Syntax | Type | Arrow Style | Color | Use Case |
| --- | --- | --- | --- | --- |
| `A --> B` | Data Flow | Solid arrow `→` | `#4CAF50` | Data passing between nodes |
| `A -.-> B` | Control Flow | Dashed arrow | `#F44336` | Events, control signals, containment |
| `A --- B` | Association | Solid line | `#607D8B` | General relationships |
| `A == B` | Inheritance | Thick line | `#2196F3` | Inheritance, strong dependencies |
| `A *--> B` | Composition | Filled arrow | `#FF9800` | Ownership, composition |
| `A ..> B` | Dependency | Dotted arrow | `#9C27B0` | Imports, weak dependencies |
| `A <-- B` | Reverse arrow | Arrow at the **source** end | `#4CAF50` | Control pointing back at the caller |
| `A <--> B` | Bidirectional | Arrows at **both** ends | `#4CAF50` | Two-way relationships |

### Per-End Arrow Decorators

Any connection token can be decorated with an optional `<` prefix (draws an arrowhead at the **source** end) and/or `>` suffix (draws an arrowhead at the **target** end):

```faerie
A <-- B      %% arrowhead pointing INTO A (source end)
A <--> B     %% arrowheads at both ends
B ---> A     %% plain arrow (equivalent to -->)
```

Guided (curved) connection tokens default to `arrowEnd = true`; headless and blocky tokens (`---`, `==`, `--`) render without arrowheads unless explicitly decorated. Legacy/undecorated connections render the same as before. Arrowheads are 3D cones that only appear when both endpoint objects are at FULL LOD detail.

### Labeled Connections

Two label syntaxes are supported:

**Colon style (Faerie-native):**
```faerie
App --> DataService : "uses"
```

**Pipe style (Mermaid-compatible):**
```faerie
App -->|"uses"| DataService
```

Labels are displayed on the 3D connection lines in the rendered diagram.

---

## Face-Specific Connections

Connect to a specific face of a 3D object using the `@face` suffix on the node ID:

```faerie
A@front --> B@back : "direct connection"
C@top --> D@bottom : "vertical flow"
```

Available faces depend on the node's geometry:

| Geometry | Faces |
| --- | --- |
| **Cube** | `front`, `back`, `top`, `bottom`, `left`, `right` |
| **Dodecahedron** | `face_0` through `face_11` (12 faces) |
| **Tetrahedron** | `front`, `left`, `right`, `bottom` |

---

## Node Properties

Attach inline properties after the node declaration, or use a multi-line property block on the following line.

### Inline Properties

```faerie
App{Component: Main Application} {color: "blue", scale: "2,1,1"}
DataService[Function: Data Processing] {color: "#4CAF50"}
```

### Multi-Line Property Blocks

```faerie
UserService{Component: User Service}
{
  codeFilePath: "src/services/userService.ts"
  fileSize: "2.4KB"
  exports: "UserService, createUser"
}
```

Property values support strings, numbers, and arrays:

```faerie
NodeA[Function: Handler]
{
  color: "#4CAF50"
  opacity: 0.7
  position: [0, 5, 0]
}
```

### Standard Properties

| Property | Type | Description |
| --- | --- | --- |
| `color` | string | Hex color or CSS color name |
| `opacity` | number | 0.0 to 1.0 |
| `scale` | string | Comma-separated x,y,z values |
| `position` | array | [x, y, z] coordinates |
| `codeFilePath` | string | Source file path (emitted by scanner) |
| `fileSize` | string | File size (emitted by scanner) |
| `exports` | string | Exported symbols (emitted by scanner) |

---

## Flow Path Tracking

Flow paths let you define and trace complete data paths that span multiple nodes across your application — not just individual point-to-point connections.

### The `flowpath` Directive

Define a named, multi-hop data path in a single line. This auto-creates tagged connections between each adjacent pair of nodes:

```faerie
flowpath "userDataFlow" : A --> B --> C --> D
```

This creates 3 connections (A→B, B→C, C→D), all tagged with the `userDataFlow` identifier so the entire path can be queried and traced as a unit.

Full syntax options:

```faerie
%% Basic flow path
flowpath "name" : NodeA --> NodeB --> NodeC

%% With a custom arrow type (applies to all connections in the path)
flowpath "eventPipeline" (-.->): Input --> Transform --> Output

%% With a description
flowpath "requestLifecycle" : Client --> API --> DB --> API --> Client : "full request cycle"
```

If a `flowpath` references a connection that already exists between two adjacent nodes, it tags the existing connection instead of creating a duplicate.

### The `#tag` Syntax on Connections

Tag individual connections with one or more flow path names using `#`:

```faerie
A --> B : "payload" #userDataFlow
B --> C #userDataFlow #auditTrail
C --> D #auditTrail
```

This is useful when you want to manually compose flow paths from existing connections rather than auto-generating them.

### Combining Both Approaches

You can freely mix `flowpath` directives with `#tag` connections:

```faerie
%% Nodes
UI{Component: User Interface}
API[Function: API Handler]
Auth[Function: Auth Service]
DB[[Store: Database]]
Cache[Function: Cache Layer]

%% Explicit connections
UI --> API : "request" #userFlow
API --> Auth : "validate"

%% Flow path reuses existing UI-->API connection, creates the rest
flowpath "userFlow" : UI --> API --> Auth --> DB

%% A separate flow path through the cache layer
flowpath "cachedRead" : UI --> API --> Cache --> DB
```

---

## Nested Grouping

The parser automatically nests functions inside their connected components based on connection relationships:

```faerie
%% Functions connected to a component are automatically nested inside it
UserService{Component: User Service}
validateUser[Function: User Validation]
authenticateToken[Function: Token Authentication]

validateUser --> UserService : "validates"
authenticateToken --> UserService : "authenticates"
```

**Result:**
- Functions become child nodes inside their connected component
- Parent components scale up to contain children
- Parent-child relationships are tracked in the data structure

The scanner also emits file container nodes (e.g. `App_file[Function: App]{codeFilePath: "..."}`) that wrap a file's exports, connected via `-.->` : `"contains"`.

---

## Container Grouping

The renderer automatically groups root nodes by type into labeled containers: **Services**, **Hooks**, **Stores**, **Backend**, **Libraries**, **Utilities**, **Workers**, **Shaders**, **Classes**, **Interfaces**, **Variables**, and **Constants**.

---

## LLM Indexing & Consumption

Beyond authoring, Hoverchart/CodeHedron indexes the Faerie diagram and its parts so the LLM in Space Chat can reason about the architecture. This section documents how the diagram is stored, retrieved, and surfaced.

### The Diagram Entry

The full diagram markdown is indexed as a single ContentStore entry under the id `faerie:diagram` (contentStoreWorker.js). It is:

- Tagged `architecture`, `faerie`, `diagram`
- Chunked at **3000 characters with a 300-character overlap** (the repo-file chunk config) and keyword-indexed in the ContentStore's inverted index
- **Persisted to IndexedDB**, so it survives a page refresh and can be re-read on demand

### Hidden From `search_code`

Because the entry's id uses the `faerie:` prefix (not `repo:`), the `search_code` / `grep` tools do **not** scan it — raw Faerie markdown is intentionally kept out of search results. The LLM accesses the diagram only through dedicated mechanisms, not free-text search.

### Per-Node Scene Indexing

Each parsed node that becomes a 3D object is also indexed individually as a `scene:<nodeId>` entry (contentStoreWorker.js), containing:

```
[<nodeId>] (<nodeType>) "<name>"
```

plus any inline code attached to the node. Each entry is tagged with its own node id, so individual nodes can be looked up directly.

### The `architecture-map` Skill

The primary way the LLM reads the diagram is by activating the `architecture-map` skill. When invoked, it:

1. Fetches the `faerie:diagram` entry from the ContentStore
2. Reconstructs the exact original text via `joinChunks` (overlapping boundaries are removed so the text is byte-identical)
3. Injects an **excerpt capped at 3000 characters** into the system prompt, truncated with `... (diagram truncated)` for larger diagrams

This is presented alongside the component→file index, dependency graph summary, and detected architectural communities. The retrieval orchestrator also auto-loads `architecture-map`, `import-analysis`, and `community-architecture` for relevant tasks.

### When It's Refreshed

The `faerie:diagram` entry is repopulated from the freshly generated markdown on **every scan** via `populateContentStoreWorker(diagramMarkdown)` — so after a rescan or runtime scan, the LLM sees the current architecture, not a stale copy.

### Authoring Implications

- Keep the diagram reasonably sized so the most important nodes appear within the **3000-character excerpt** the LLM sees by default; deeper parts are reachable via per-node `scene:` entries and the component/import graph skills.
- Node **ids, types, and names** matter: they become the `scene:<nodeId>` entries the LLM uses to look up individual nodes, and the readable `name` is what appears in prompts.

---

## Explicit Containment

Membership inside a parent node can be declared explicitly with the `in` keyword. The parent must be a component-style (container) node:

```faerie
B{Component: Checkout Flow}
S[Service: Payment] in <B>
T[Function: validateCart] in <B>

%% Or with a bare parent id
U[Function: helper] in B

%% Parent defined later is fine (forward references resolve after parse)
N[Function: newFeature] in <API>
API{Component: API Gateway}
```

Explicit `in` membership **overrides** automatic nesting from connection inference. Members are placed inside the parent's boundary at layout time, and the parent scales to contain them. The parent id survives the worker round-trip via node metadata.

---

## Boundaries and Junctions

### Boundary

A boundary draws a translucent container around its members:

```faerie
{Boundary: PCI-DSS Zone}
Payment[Service: Payment Gateway] in <PCI-DSS Zone>
Refund[Function: Refund Handler] in <PCI-DSS Zone>
```

The boundary label doubles as the node id. Use it in `in <...>` membership and connections exactly like a normal id — spaces are allowed inside `<>` references (e.g. `in <PCI-DSS Zone>`); keep the label space-free if you also want to reference it in connection endpoints (e.g. `Zone --> API`). Any node placed inside a boundary via `in` becomes a member of the enclosing boundary. Boundaries render as translucent bounding boxes that scale to enclose their members; they are **not** regular 3D objects themselves.

### Junction

A junction is a small marker node used to visualize routing, merge, or branch points in a flow:

```faerie
junction J1
Router --> J1 : "dispatch"
J1 --> ServiceA
J1 --> ServiceB
```

Junctions render as small cubes and are excluded from container type-grouping.

---

## Directives (`align`, `style`, `relstyle`)

### Alignment: `align row|column`

Snap nodes onto a shared line. `align row A B C` places A, B, C on the same horizontal line (shared Y); `align column D E F` places D, E, F on the same vertical line (shared X). Positions within the row/column keep their existing relative spacing:

```faerie
align row B U
align column A E
```

### Styling: `style`

Apply visual properties to a list of node ids *or type keywords* (matched by type — e.g. every `Service`). Supported properties: `color`, `opacity`, `scale`:

```faerie
style Service, Datapath { color: "#FF9800" }
style S3 { color: "#4CAF50", opacity: 0.9, scale: "1.5,1.5,1.5" }
```

### Connection styling: `relstyle`

Style every connection of a given connection *type keyword*:

```faerie
relstyle dataflow { color: "#00BCD4", lineStyle: "dashed" }
```

Supported properties: `color` (arrowheads follow the connection color), `opacity`, and `lineStyle` (`solid` | `dashed` | `dotted` | `thick`).

---

## Complete Example

```faerie
graph3d "E-Commerce Platform"

%% Components (Dodecahedrons — can become containers for functions)
App{Component: Main Application}
UI{Component: User Interface}
API{Component: API Gateway}

%% Functions (Cubes — can be nested in components)
processData[Function: Data Processing]
validateUser[Function: User Validation]
renderUI[Function: UI Rendering]

%% Hooks (Cubes)
useAuth[Hook: useAuth]
useForm[Hook: useForm]
useTheme[Hook: useTheme]

%% Stores (Cubes via double brackets)
UserDB[[Store: User Database]]
ConfigDB[[Store: Configuration Store]]

%% External Services (Tetrahedrons)
PaymentAPI((Service: Payment Gateway))
EmailService((Service: Email Provider))

%% Libraries (Cubes via angle brackets)
ReactLib<Library: React>
ExpressLib<Library: Express.js>

%% Classes and Interfaces
UserModel[[Class: User Model]]
IAuthService[[Interface: IAuthService]]

%% Variables and Constants
APP_VERSION[Constant: APP_VERSION]
maxRetries[Variable: maxRetries]

%% Labeled connections
processData --> API : "processes requests"
validateUser --> API : "validates tokens"
renderUI --> UI : "renders components"

%% Hook connections
useAuth --> UI : "provides auth state"
useForm --> UI : "manages form state"
useTheme --> UI : "provides theme"

%% Component connections
App --> UI : "renders"
App --> API : "calls"
API --> UserDB : "queries"
API --> PaymentAPI : "payment processing"
API -.-> EmailService : "notifications"

%% Composition and inheritance
UserModel *--> UserDB : "owned by"
AdminUI == UI : "extends"

%% Dependency
processData ..> ReactLib : "imports"

%% Library dependencies
UI --> ReactLib : "uses"
API --> ExpressLib : "uses"

%% Face-specific connections
App@front --> UI@back : "direct rendering"
API@top --> UserDB@bottom : "data flow"

%% Flow paths
flowpath "requestCycle" : App --> API --> UserDB : "full request"
flowpath "cachedRead" : App --> API --> ConfigDB

%% Multi-line properties
EmailService
{
  codeFilePath: "src/services/email.ts"
  fileSize: "3.1KB"
}
```

---

## Output

- Ensure the markdown file contains all relevant nodes and connections to represent the codebase architecture accurately.
- Validate the syntax to ensure compatibility with the 3D AST generator.
- Duplicate node IDs are silently skipped with a console warning.
- References to undefined node IDs in connections produce a validation warning but are non-fatal.

## Deliverable

- Provide a `.md` file containing the Faerie syntax inside a ` ```faerie ` fenced code block for the 3D diagram.
