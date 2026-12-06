import React from 'react';
import { Bullet } from './LandingPage';

/**
 * Faerie syntax guide page — hand-built from Faeriesyntaxguide.md. Styled like
 * the Features page (same header treatment, landing theme variables), laid out
 * as a sequential reference document: syntax tables, fenced examples, and the
 * notes an author needs to write Faerie markdown.
 */

const BRACKET_STYLES = [
  ['`A{Type: name}`', 'Dodecahedron', 'Components (default container type)'],
  ['`B[Type: name]`', 'Cube', 'Functions, hooks, classes, interfaces, variables, constants'],
  ['`C[[Type: name]]`', 'Cube', 'Stores, data models'],
  ['`D((Type: name))`', 'Tetrahedron', 'Services, external APIs'],
  ['`E<Type: name>`', 'Cube', 'Libraries, datapaths'],
  ['`U~Person: name~`', 'Sphere', 'People, actors, roles'],
];

const NODE_KEYWORDS = [
  ['Component', 'comp', '#2196F3', 'UI components, modules'],
  ['Function', 'func', '#4CAF50', 'Functions, methods'],
  ['Hook', '—', '#E91E63', 'React hooks, custom hooks'],
  ['Store', '—', '#9C27B0', 'Databases, data stores, state'],
  ['Service', 'svc', '#FF9800', 'External services, APIs'],
  ['Library', 'lib', '#00BCD4', 'External libraries, packages'],
  ['Module', 'mod', '#9C27B0', 'Modules, boundaries'],
  ['Class', '—', '#F44336', 'Classes, data models'],
  ['Interface', 'iface', '#00BCD4', 'TypeScript interfaces, contracts'],
  ['Variable', 'var', '#FFEB3B', 'Variables, configuration values'],
  ['Constant', 'const', '#795548', 'Constants, enums'],
  ['Datapath', 'data', '#FF9800', 'Data pipelines (no 3D object rendered)'],
  ['Endpoint', 'route', '#4CAF50', 'API endpoints, routes'],
  ['Guard', 'middleware', '#4CAF50', 'Auth guards, middleware'],
  ['Boundary', '—', '#E0E0E0', 'System/domain boundary (no object; encloses members)'],
  ['Person', 'actor', '#FFC107', 'People, actors, roles'],
  ['Junction', '—', '#888888', 'Merge/branch points (small cube)'],
  ['Model', '—', '#9C27B0', 'Database models, schemas'],
];

const CONNECTION_TYPES = [
  ['`A --> B`', 'Data Flow', 'Solid arrow', 'Data passing between nodes'],
  ['`A -.-> B`', 'Control Flow', 'Dashed arrow', 'Events, control signals, containment'],
  ['`A --- B`', 'Association', 'Solid line', 'General relationships'],
  ['`A == B`', 'Inheritance', 'Thick line', 'Inheritance, strong dependencies'],
  ['`A *--> B`', 'Composition', 'Filled arrow', 'Ownership, composition'],
  ['`A ..> B`', 'Dependency', 'Dotted arrow', 'Imports, weak dependencies'],
  ['`A <-- B`', 'Reverse arrow', 'Arrow at the source end', 'Control pointing back at the caller'],
  ['`A <--> B`', 'Bidirectional', 'Arrows at both ends', 'Two-way relationships'],
];

const GEOMETRY_FACES = [
  ['Cube', '`front`, `back`, `top`, `bottom`, `left`, `right`'],
  ['Dodecahedron', '`face_0` through `face_11` (12 faces)'],
  ['Tetrahedron', '`front`, `left`, `right`, `bottom`'],
];

const STANDARD_PROPERTIES = [
  ['`color`', 'string', 'Hex color or CSS color name'],
  ['`opacity`', 'number', '0.0 to 1.0'],
  ['`scale`', 'string', 'Comma-separated x,y,z values'],
  ['`position`', 'array', '[x, y, z] coordinates'],
  ['`codeFilePath`', 'string', 'Source file path (emitted by scanner)'],
  ['`fileSize`', 'string', 'File size (emitted by scanner)'],
  ['`exports`', 'string', 'Exported symbols (emitted by scanner)'],
];

const CONTAINER_GROUPS = [
  'Services', 'Hooks', 'Stores', 'Backend', 'Libraries', 'Utilities',
  'Workers', 'Shaders', 'Classes', 'Interfaces', 'Variables', 'Constants',
];

const Code = ({ children }) => (
  <pre className="faerie-code"><code>{children}</code></pre>
);

const DocTable = ({ head, rows, firstColCode }) => (
  <div className="faerie-table-wrap">
    <table className="faerie-table">
      <thead>
        <tr>{head.map((h) => <th key={h}>{h}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row[0]}>
            {row.map((cell, i) => (
              <td key={i} className={i === 0 && firstColCode !== false ? 'faerie-code-cell' : ''}>
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const Section = ({ id, title, children }) => (
  <section id={id} className="faerie-section">
    <h2>{title}</h2>
    {children}
  </section>
);

const P = ({ children }) => <p>{children}</p>;

function LandingFaerie({ onBack }) {
  return (
    <div className="features-page faerie-doc">
      <header className="features-header">
        <div className="features-header-copy">
          <p className="faerie-eyebrow">Diagram language</p>
          <h1 className="features-title">
            Faerie Markdown{' '}
            <span className="landing-gradient-text">syntax guide</span>
          </h1>
          <p className="features-intro">
            Faerie (formerly Merfolk) is a 3D relational diagram language used to
            represent codebase architecture. Faerie markdown is parsed by the 3D
            AST generator and rendered as interactive 3D diagrams in CodeHedron.
            This guide covers the full syntax.
          </p>
        </div>
        {onBack && (
          <button type="button" className="features-back" onClick={onBack}>
            ← Back
          </button>
        )}
      </header>

      <div className="faerie-callout">
        <strong>Naming and compatibility.</strong> &quot;Merfolk&quot; has been
        renamed to <strong>Faerie</strong>. Diagrams live in fenced code blocks
        starting with <code>```faerie</code> (optional title:{' '}
        <code>```faerie &quot;Title&quot;</code>); the legacy{' '}
        <code>```merfolk</code> fence is still accepted, so previously saved
        markdown keeps parsing. Repository and runtime scan output is emitted as
        a <code>```faerie</code> code block.
      </div>

      <Section id="faerie-declaration" title="Diagram declaration">
        <P>Declare a diagram with a title at the top of the Faerie block:</P>
        <Code>{`graph3d "My Application Architecture"`}</Code>
        <P>or equivalently:</P>
        <Code>{`ast3d "My Application Architecture"`}</Code>
        <P>You can also use standalone title and description lines:</P>
        <Code>{`title: "My Application Architecture"
description: "Full system overview including services and data stores"`}</Code>
      </Section>

      <Section id="faerie-comments" title="Comments">
        <P>Two comment styles are supported, ignored by the parser:</P>
        <Code>{`%% This is a comment or section header
// This is also a comment`}</Code>
        <P>Comments can appear anywhere in the diagram.</P>
      </Section>

      <Section id="faerie-nodes" title="Node types">
        <P>
          Nodes are declared with an identifier and a bracket style that
          determines its type and 3D geometry. The label inside the brackets uses
          the format <code>Type: Display Name</code>.
        </P>
        <DocTable
          head={['Syntax', 'Geometry', 'Use case']}
          rows={BRACKET_STYLES}
        />
        <h3>Node type keywords</h3>
        <DocTable
          head={['Keyword', 'Alias', 'Color', 'Use case']}
          rows={NODE_KEYWORDS}
        />
        <P>Any unrecognized type keyword defaults to Component (dodecahedron).</P>
        <h3>Node ID rules</h3>
        <P>
          Node IDs may contain <code>A-Z a-z 0-9 _ / . -</code>. The{' '}
          <code>@</code> character is reserved as the face separator and cannot
          appear in node IDs. The scanner replaces a leading <code>@</code> with{' '}
          <code>_</code> for npm scoped packages.
        </P>
        <Code>{`%% Package-style IDs
firebase-admin/app[Function: init]
eslint-plugin-react[Library: React Plugin]

%% Scoped package (scanner output)
_scope/package[Function: handler]`}</Code>
      </Section>

      <Section id="faerie-connections" title="Connection types">
        <DocTable
          head={['Syntax', 'Type', 'Arrow style', 'Use case']}
          rows={CONNECTION_TYPES}
        />
        <h3>Per-end arrow decorators</h3>
        <P>
          Any connection token can be decorated with an optional{' '}
          <code>&lt;</code> prefix (arrowhead at the source end) and/or{' '}
          <code>&gt;</code> suffix (arrowhead at the target end):
        </P>
        <Code>{`A <-- B      %% arrowhead pointing INTO A (source end)
A <--> B     %% arrowheads at both ends
B ---> A     %% plain arrow (equivalent to -->)`}</Code>
        <P>
          Guided (curved) connection tokens default to an arrowhead at the target
          end; headless and blocky tokens (<code>---</code>, <code>==</code>,{' '}
          <code>--</code>) render without arrowheads unless explicitly
          decorated. Arrowheads are 3D cones that appear when both endpoint
          objects are at full LOD detail.
        </P>
        <h3>Labeled connections</h3>
        <P>Two label syntaxes are supported:</P>
        <Code>{`%% Colon style (Faerie-native)
App --> DataService : "uses"

%% Pipe style (Mermaid-compatible)
App -->|"uses"| DataService`}</Code>
        <P>Labels are displayed on the 3D connection lines.</P>
      </Section>

      <Section id="faerie-faces" title="Face-specific connections">
        <P>
          Connect to a specific face of a 3D object using the{' '}
          <code>@face</code> suffix on the node ID:
        </P>
        <Code>{`A@front --> B@back : "direct connection"
C@top --> D@bottom : "vertical flow"`}</Code>
        <P>Available faces depend on the node&rsquo;s geometry:</P>
        <DocTable head={['Geometry', 'Faces']} rows={GEOMETRY_FACES} />
      </Section>

      <Section id="faerie-properties" title="Node properties">
        <P>
          Attach inline properties after the node declaration, or use a
          multi-line property block on the following line. Values support
          strings, numbers, and arrays.
        </P>
        <Code>{`App{Component: Main Application} {color: "blue", scale: "2,1,1"}
DataService[Function: Data Processing] {color: "#4CAF50"}`}</Code>
        <Code>{`UserService{Component: User Service}
{
  codeFilePath: "src/services/userService.ts"
  fileSize: "2.4KB"
  exports: "UserService, createUser"
}`}</Code>
        <h3>Standard properties</h3>
        <DocTable head={['Property', 'Type', 'Description']} rows={STANDARD_PROPERTIES} />
      </Section>

      <Section id="faerie-flowpaths" title="Flow path tracking">
        <P>
          Flow paths define complete data paths that span multiple nodes — not
          just individual point-to-point connections.
        </P>
        <h3>The flowpath directive</h3>
        <P>
          A named, multi-hop path in a single line. This auto-creates tagged
          connections between each adjacent pair of nodes:
        </P>
        <Code>{`flowpath "userDataFlow" : A --> B --> C --> D`}</Code>
        <P>
          This creates three connections (A→B, B→C, C→D), all tagged with{' '}
          <code>userDataFlow</code> so the entire path can be queried and traced
          as a unit. Full syntax options:
        </P>
        <Code>{`%% Basic flow path
flowpath "name" : NodeA --> NodeB --> NodeC

%% With a custom arrow type (applies to all connections in the path)
flowpath "eventPipeline" (-.->): Input --> Transform --> Output

%% With a description
flowpath "requestLifecycle" : Client --> API --> DB --> API --> Client : "full request cycle"`}</Code>
        <P>
          If a <code>flowpath</code> references a connection that already exists
          between two adjacent nodes, it tags the existing connection instead of
          creating a duplicate.
        </P>
        <h3>The #tag syntax on connections</h3>
        <P>Tag individual connections with one or more flow path names:</P>
        <Code>{`A --> B : "payload" #userDataFlow
B --> C #userDataFlow #auditTrail
C --> D #auditTrail`}</Code>
        <h3>Combining both approaches</h3>
        <Code>{`%% Nodes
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
flowpath "cachedRead" : UI --> API --> Cache --> DB`}</Code>
      </Section>

      <Section id="faerie-nesting" title="Nested and container grouping">
        <P>
          The parser automatically nests functions inside their connected
          components. Functions become child nodes inside their connected
          component, the parent scales up to contain them, and parent-child
          relationships are tracked.
        </P>
        <Code>{`%% Functions connected to a component are automatically nested inside it
UserService{Component: User Service}
validateUser[Function: User Validation]
authenticateToken[Function: Token Authentication]

validateUser --> UserService : "validates"
authenticateToken --> UserService : "authenticates"`}</Code>
        <P>
          The renderer also groups root nodes by type into labeled containers:
        </P>
        <ul className="feature-list">
          {CONTAINER_GROUPS.map((group) => (
            <Bullet key={group}>{group}</Bullet>
          ))}
        </ul>
      </Section>

      <Section id="faerie-containment" title="Explicit containment">
        <P>
          Membership inside a parent node can be declared explicitly with the{' '}
          <code>in</code> keyword. The parent must be a component-style
          (container) node. Explicit <code>in</code> membership overrides
          automatic nesting from connection inference.
        </P>
        <Code>{`B{Component: Checkout Flow}
S[Service: Payment] in <B>
T[Function: validateCart] in <B>

%% Or with a bare parent id
U[Function: helper] in B

%% Parent defined later is fine (forward references resolve after parse)
N[Function: newFeature] in <API>
API{Component: API Gateway}`}</Code>
      </Section>

      <Section id="faerie-boundaries" title="Boundaries and junctions">
        <h3>Boundary</h3>
        <P>
          A boundary draws a translucent container around its members. The
          boundary label doubles as the node id — use it in{' '}
          <code>in &lt;...&gt;</code> membership and connections exactly like a
          normal id. Boundaries render as translucent bounding boxes that scale
          to enclose their members; they are not regular 3D objects themselves.
        </P>
        <Code>{`{Boundary: PCI-DSS Zone}
Payment[Service: Payment Gateway] in <PCI-DSS Zone>
Refund[Function: Refund Handler] in <PCI-DSS Zone>`}</Code>
        <h3>Junction</h3>
        <P>
          A junction is a small marker node used to visualize routing, merge, or
          branch points in a flow. Junctions render as small cubes and are
          excluded from container type-grouping.
        </P>
        <Code>{`junction J1
Router --> J1 : "dispatch"
J1 --> ServiceA
J1 --> ServiceB`}</Code>
      </Section>

      <Section id="faerie-directives" title="Directives (align, style, relstyle)">
        <h3>Alignment: align row | column</h3>
        <P>
          Snap nodes onto a shared line. <code>align row A B C</code> places A,
          B, C on the same horizontal line (shared Y);{' '}
          <code>align column D E F</code> places D, E, F on the same vertical
          line (shared X).
        </P>
        <Code>{`align row B U
align column A E`}</Code>
        <h3>Styling: style</h3>
        <P>
          Apply visual properties to a list of node ids or type keywords
          (matched by type — e.g. every <code>Service</code>). Supported
          properties: <code>color</code>, <code>opacity</code>,{' '}
          <code>scale</code>:
        </P>
        <Code>{`style Service, Datapath { color: "#FF9800" }
style S3 { color: "#4CAF50", opacity: 0.9, scale: "1.5,1.5,1.5" }`}</Code>
        <h3>Connection styling: relstyle</h3>
        <P>Style every connection of a given connection type keyword:</P>
        <Code>{`relstyle dataflow { color: "#00BCD4", lineStyle: "dashed" }`}</Code>
        <P>
          Supported properties: <code>color</code> (arrowheads follow the
          connection color), <code>opacity</code>, and <code>lineStyle</code>{' '}
          (<code>solid</code> | <code>dashed</code> | <code>dotted</code> |{' '}
          <code>thick</code>).
        </P>
      </Section>

      <Section id="faerie-example" title="Complete example">
        <Code>{`graph3d "E-Commerce Platform"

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
}`}</Code>
      </Section>

      <Section id="faerie-indexing" title="How CodeHedron consumes your diagram">
        <P>
          Beyond authoring, CodeHedron indexes the Faerie diagram and its parts
          so the LLM in Space Chat can reason about the architecture.
        </P>
        <ul className="feature-list">
          <Bullet>
            The full diagram markdown is indexed as a single ContentStore entry
            under the id <code>faerie:diagram</code>, chunked at 3000 characters
            with a 300-character overlap and persisted to IndexedDB so it
            survives a page refresh.
          </Bullet>
          <Bullet>
            Because the entry&rsquo;s id uses the <code>faerie:</code> prefix
            (not <code>repo:</code>), the <code>search_code</code> /{' '}
            <code>grep</code> tools do not scan it — raw Faerie markdown is
            intentionally kept out of search results.
          </Bullet>
          <Bullet>
            Each parsed node is also indexed individually as a{' '}
            <code>scene:&lt;nodeId&gt;</code> entry containing its id, type,
            name and inline code, so individual nodes can be looked up directly.
          </Bullet>
          <Bullet>
            The <code>architecture-map</code> skill reads the{' '}
            <code>faerie:diagram</code> entry and injects an excerpt capped at
            3000 characters into the system prompt, alongside the component→file
            index and detected architectural communities.
          </Bullet>
          <Bullet>
            The entry is repopulated from the freshly generated markdown on
            every scan, so after a rescan the LLM sees the current architecture,
            not a stale copy.
          </Bullet>
        </ul>
        <h3>Authoring implications</h3>
        <ul className="feature-list">
          <Bullet>
            Keep the diagram reasonably sized so the most important nodes appear
            within the 3000-character excerpt the LLM sees by default; deeper
            parts are reachable via per-node <code>scene:</code> entries.
          </Bullet>
          <Bullet>
            Node ids, types and names matter: they become the{' '}
            <code>scene:&lt;nodeId&gt;</code> entries the LLM uses to look up
            individual nodes.
          </Bullet>
        </ul>
      </Section>

      <Section id="faerie-output" title="Validation notes">
        <ul className="feature-list">
          <Bullet>Duplicate node IDs are silently skipped with a console warning.</Bullet>
          <Bullet>
            References to undefined node IDs in connections produce a validation
            warning but are non-fatal.
          </Bullet>
          <Bullet>
            Deliverable: a <code>.md</code> file containing the Faerie syntax
            inside a <code>```faerie</code> fenced code block renders as the 3D
            diagram.
          </Bullet>
        </ul>
      </Section>
    </div>
  );
}

LandingFaerie.displayName = 'LandingFaerie';

export default React.memo(LandingFaerie);
