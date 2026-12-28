workspace "Lumina architecture" "Current and reference responsibility views; not two running backends." {
    !impliedRelationships false
    model {
        user = person "Operator / viewer" "Uses the remote controls and ambient display."
        images = softwareSystem "Image sources and CDNs" "Public feeds and media delivery."
        environment = softwareSystem "Weather and news" "Forecast, location lookup and sentiment inputs."
        sensor = softwareSystem "Local sensor" "Selected environmental-device adapter."
        desktop = softwareSystem "Linux desktop services" "Idle/audio checks, kiosk launch and CPU policy."
        vision = softwareSystem "Optional vision endpoint" "Configured enrichment; may be unavailable."
        google = softwareSystem "Google Photos" "Optional authenticated collection and signed media."
        lumina = softwareSystem "Lumina" "Ambient display and exemplar functional/declarative application." {
            tags "Boundary owner"
            !docs .
            web = container "Web UI" "One bundle with TV and remote roles; browser-local transient effects." "React / Chromium or remote browser"
            daemon = container "Daemon" "One native service; current and target components below are alternative views." "Node.js / Express / Socket.IO" {
                tags "Boundary owner"
                boot = component "Explicit composition and lifecycle" "server.js invokes the createApplication factory; explicit start and retryable terminal disposal; native service owns restart." "CommonJS" "Current"
                transport = component "REST and socket adapters" "server/routes.js; server/sockets.js and photoLinkRoutes.js. Commands plus source-specific endpoints." "Express / Socket.IO" "Current"
                dispatch = component "Command/effect shell" "dispatch.js plus snapshot apply/replace/sync helpers; mutates state, runs ordered effects and writers." "JavaScript" "Current"
                core = component "Functional core" "Reducers, selectors and snapshot build projections; excludes mutable apply helpers. Time/RNG need explicit inputs." "Reducers / selectors / codecs" "Current"
                workflows = component "Jobs and workflows" "server/jobs, server/runtime, manual-feed and photo-link services; bounded workflows with injected effects and shared state." "JavaScript" "Current"
                adapters = component "External adapters" "Provider, desktop and device effects in server/services; excludes history, private-note, manual-feed and photo-link owners." "JavaScript" "Current"
                persistence = component "Persistence and codecs" "server/config, sensorHistory, photoComments, manualFeedStore and photo-link store; codecs plus file/SQLite writers." "Files / node:sqlite" "Current"
                state = component "Shared mutable shell state" "screensaverState, collections and runtime caches; domain snapshots are projections." "In-process data, not a new store" "Current"

                targetBoot = component "TARGET: composition root" "Same service; explicit start/stop and injected dependencies; no import-time scheduling." "CommonJS" "Target"
                targetTransport = component "TARGET: boundary adapters" "Existing REST/socket contracts; command dispatcher is required." "Express / Socket.IO" "Target"
                targetDispatch = component "TARGET: command/effect shell" "Same shared state, mutable snapshot application and ordered effects; writers supplied by composition." "JavaScript" "Target"
                targetCore = component "TARGET: functional core" "Keep reducers/selectors and pure projections; exclude mutable application and I/O." "Pure functions + explicit time/RNG" "Target"
                targetWorkflows = component "TARGET: bounded workflows" "Existing jobs/runtimes own vision and refresh work; one lifecycle, run-local failure facts." "JavaScript" "Target"
                targetAdapters = component "TARGET: external adapters" "Existing providers/OS/device boundaries; extend proved request policy only where needed." "JavaScript" "Target"
                targetPersistence = component "TARGET: persistence adapters" "Existing JSON/SQLite formats and atomic merge behavior; no migration or new database." "Files / node:sqlite" "Target"
            }
            json = container "Application files" "Settings, collections, active categories and other metadata except the separate Google cache; existing formats." "JSON / private environment files" "Store"
            googleCache = container "Google cache and media" "Existing source-owned cache JSON and local media files, separate from collections and feed membership." "JSON / media files" "Store"
            history = container "Sensor history" "Existing local telemetry database; no separate database server." "SQLite file" "Store"
            manualStore = container "Manual feeds" "Optional private feed membership and ordering; opened lazily when configured." "SQLite file" "Store"
        }

        user -> lumina "Views and controls" "Browser interaction"
        lumina -> images "Fetches media and feed data" "HTTP(S)"
        lumina -> environment "Reads forecasts and news" "HTTP(S)"
        lumina -> sensor "Polls selected device" "LAN HTTP"
        lumina -> desktop "Reads session activity and controls kiosk" "D-Bus / process commands"
        lumina -> vision "Optionally enriches photos" "Configured HTTP(S)"
        lumina -> google "Optionally reads authenticated photos" "OAuth / HTTPS"

        user -> web "Uses TV or remote role" "Browser interaction"
        web -> daemon "REST mutations/queries; Socket.IO live events" "HTTP / WebSocket"
        web -> images "Loads media" "HTTP(S)"
        web -> google "Opens authorization and Picker" "Browser navigation / HTTPS"
        daemon -> json "Read / merge / replace; cooperating writer lock when configured" "Filesystem"
        daemon -> googleCache "Read and update source cache and local media" "Filesystem"
        daemon -> history "Record and query telemetry" "node:sqlite"
        daemon -> manualStore "Read and change private feed membership" "node:sqlite"
        daemon -> images "Crawls feeds" "HTTP(S)"
        daemon -> environment "Reads forecast/news" "HTTP(S)"
        daemon -> sensor "Polls adapter" "LAN HTTP"
        daemon -> desktop "Checks idle/audio; launches tracked kiosk" "D-Bus / process commands"
        daemon -> vision "Optional enrichment" "Configured HTTP(S)"
        daemon -> google "Authenticated source operations" "OAuth / HTTPS"

        boot -> core "Uses selectors and policy" "In-process call"
        boot -> transport "Registers" "In-process call / reference"
        boot -> dispatch "Constructs" "In-process call / reference"
        boot -> workflows "Constructs and owns explicit start/stop" "In-process call / reference"
        boot -> adapters "Configures and invokes" "In-process call / reference"
        boot -> persistence "Loads and saves" "In-process call / reference"
        boot -> state "Initializes and mutates" "In-process call / reference"
        transport -> dispatch "Dispatches decoded commands" "In-process call / reference"
        transport -> workflows "Manual-feed, occurrence-curation and photo-link routes invoke workflows" "In-process call / reference"
        transport -> persistence "Private-note source guard and injected curation readers" "In-process call / reference"
        transport -> state "Picker sync can refresh the selected photo list" "In-process call / reference"
        transport -> core "Decodes and projects" "In-process call / reference"
        transport -> adapters "Source-local queries / compatibility" "In-process call / reference"
        dispatch -> core "Reduces and projects" "In-process call / reference"
        dispatch -> state "Applies snapshot" "In-process call / reference"
        dispatch -> persistence "Invokes concrete writers supplied by composition" "In-process call / reference"
        dispatch -> adapters "Invokes injected Google-cache curation writer" "In-process call / reference"
        dispatch -> workflows "Invokes injected effect callbacks" "In-process call / reference"
        workflows -> dispatch "Occurrence publication applies the snapshot helper, not command dispatch" "In-process call / reference"
        workflows -> core "Derives policy and selection" "In-process call / reference"
        workflows -> state "Updates feeds and runtime values" "In-process call / reference"
        workflows -> adapters "Calls external effects" "In-process call / reference"
        workflows -> persistence "Reads and persists results" "In-process call / reference"
        adapters -> transport "Google sync and recovery can invoke the route-supplied protected-ID reader" "In-process callback"
        adapters -> core "Use source reference validation and retention policy" "In-process call / reference"
        adapters -> persistence "Google sync invokes injected feed reference admission" "In-process call / reference"
        adapters -> googleCache "Read / replace cache and local media" "Filesystem"
        persistence -> adapters "Private-note admission reads local Google-cache observations when needed" "In-process call / reference"
        persistence -> workflows "Link confirmation and manual-feed validators are invoked synchronously" "In-process callback"
        persistence -> core "Uses normalization/policy" "In-process call / reference"
        persistence -> json "Reads / writes" "Filesystem"
        persistence -> history "Records / queries" "node:sqlite"
        persistence -> manualStore "Reads / writes private feed store" "node:sqlite"
        web -> transport "Current HTTP / live channel" "HTTP / WebSocket"

        targetBoot -> targetTransport "Registers with explicit callbacks" "In-process call / reference"
        targetBoot -> targetDispatch "Injects shared state and effects" "In-process call / reference"
        targetBoot -> targetWorkflows "Owns start/stop" "In-process call / reference"
        targetBoot -> targetAdapters "Supplies concrete adapters" "In-process call / reference"
        targetBoot -> targetPersistence "Supplies existing stores" "In-process call / reference"
        targetTransport -> targetDispatch "Durable command dispatch" "In-process call / reference"
        targetTransport -> targetCore "Decode / project" "In-process call / reference"
        targetTransport -> targetAdapters "Source-local read/auth operations" "In-process call / reference"
        targetDispatch -> targetCore "Reduce / project" "In-process call / reference"
        targetDispatch -> targetWorkflows "Invoke supplied workflow callbacks" "In-process call / reference"
        targetDispatch -> targetPersistence "Invoke supplied writer callbacks" "In-process call / reference"
        targetWorkflows -> targetCore "Plan / select / normalize" "In-process call / reference"
        targetWorkflows -> targetAdapters "Execute bounded external work" "In-process call / reference"
        targetWorkflows -> targetPersistence "Persist accepted results" "In-process call / reference"
        targetPersistence -> targetCore "Use existing codecs and policy" "In-process call / reference"
        targetPersistence -> json "Same formats / merge semantics" "Filesystem"
        targetPersistence -> history "Same telemetry store" "node:sqlite"
        targetPersistence -> manualStore "Same optional private feed store" "node:sqlite"
        web -> targetTransport "Same wire contracts" "HTTP / WebSocket"
    }
    configuration {
        scope softwaresystem
    }
    views {
        systemContext lumina "context" {
            title "CURRENT - Lumina system context"
            include user lumina images environment sensor desktop vision google
            autoLayout lr
        }
        container lumina "containers" {
            title "CURRENT AND TARGET - unchanged containers"
            include user web daemon json googleCache history manualStore images environment sensor desktop vision google
            autoLayout lr
        }
        component daemon "current-components" {
            title "CURRENT - explicit composition and owned resource lifecycle"
            include boot transport dispatch core workflows adapters persistence state
            autoLayout lr
        }
        component daemon "target-components" {
            title "REFERENCE TARGET - same daemon, one-way internal responsibilities"
            include targetBoot targetTransport targetDispatch targetCore targetWorkflows targetAdapters targetPersistence
            autoLayout lr
        }
        styles {
            element "Element" {
                background #274c77
                color #ffffff
                fontSize 20
            }
            element "Person" {
                shape Person
            }
            element "Boundary owner" {
                background #e8f1f8
                color #263746
            }
            element "Store" {
                shape Cylinder
            }
            element "Target" {
                background #23664a
            }
        }
    }
}