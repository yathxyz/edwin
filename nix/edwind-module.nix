# services.edwind: edwind as a system service, the server counterpart of programs.edwin's user daemon. One
# edwind owns a notes directory and serves every client on its socket: edwinclient and `edwinclient -c` (locally
# or over ssh), Workbench's wb-web and wb, and edwin-front (services.edwind.front, edwin-web on its own origin).
# Clients that need it order themselves after edwind.service; edwind needs none of them (without hubSocket, only
# processes are unavailable).
self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  inherit (lib)
    mkEnableOption
    mkIf
    mkMerge
    mkOption
    types
    ;
  cfg = config.services.edwind;
  userCfg = config.users.users.${cfg.user};
  home = userCfg.home;
  json = pkgs.formats.json { };

  expandHome =
    p:
    if p == "~" then
      home
    else if lib.hasPrefix "~/" p then
      home + lib.removePrefix "~" p
    else
      p;
  writable = map expandHome cfg.writablePaths;
  # R14.8: never writable, whatever writablePaths says. edit.json refuses them and the unit mounts them read-only.
  refusePaths = [
    "${home}/.ssh"
    "${home}/.config/systemd"
    "${home}/.local/share/systemd"
  ];
  # The writable parents of refusePaths, bound onto themselves: a mount point cannot be renamed, so nothing can
  # move ~/.config aside and create a fresh ~/.config/systemd that the user manager would read.
  pinnedPaths = [
    "${home}/.config"
    "${home}/.local"
    "${home}/.local/share"
  ];

  # Backends with a key file get a LoadCredential entry and name it here; the key never enters the config.
  backend =
    name: b:
    lib.filterAttrs (_: v: v != null) {
      inherit (b) baseUrl;
      credential = if b.apiKeyFile != null then "${name}-api-key" else null;
    };
  credentials =
    lib.optional (
      cfg.models.anthropic.apiKeyFile != null
    ) "anthropic-api-key:${cfg.models.anthropic.apiKeyFile}"
    ++ lib.optional (
      cfg.models.openai.apiKeyFile != null
    ) "openai-api-key:${cfg.models.openai.apiKeyFile}"
    ++ lib.optional (cfg.brain.tokenFile != null) "${brainCredential}:${cfg.brain.tokenFile}"
    ++ lib.optional (cfg.brain.readTokenFile != null) "${brainReadCredential}:${cfg.brain.readTokenFile}"
    ++ lib.optional (cfg.brain.taskTokenFile != null) "${brainTaskCredential}:${cfg.brain.taskTokenFile}"
    ++ lib.optional (cfg.brain.notesTokenFile != null) "${brainNotesCredential}:${cfg.brain.notesTokenFile}"
    ++ lib.optional (cfg.brain.reviewsTokenFile != null) "${brainReviewsCredential}:${cfg.brain.reviewsTokenFile}"
    ++ lib.optional (cfg.agentHub != null) "${agentHubCredential}:${toString cfg.agentHub.tokenFile}"
    ++ lib.mapAttrsToList (name: c: "${name}:${c.file}") cfg.credentials;
  # brain's tokens: the projector's and those the brain-* commands read and write with.
  # These are not among the credentials Scheme can name.
  brainCredential = "brain-token";
  brainReadCredential = "brain-read-token";
  brainTaskCredential = "brain-task-token";
  brainNotesCredential = "brain-notes-token";
  brainReviewsCredential = "brain-reviews-token";
  agentHubCredential = "agent-hub-token";

  editJson = json.generate "edwind.json" (
    {
      inherit (cfg)
        socket
        stateDir
        configDir
        notesDir
        host
        logLevel
        ;
      writablePaths = writable;
      inherit refusePaths;
      models = {
        anthropic = backend "anthropic" cfg.models.anthropic;
        openai = backend "openai" cfg.models.openai;
        tiers = cfg.models.tiers;
        credentials = lib.mapAttrs (_: c: { inherit (c) origin; }) cfg.credentials;
      };
    }
    // lib.optionalAttrs (cfg.brain.url != null) {
      brain =
        {
          inherit (cfg.brain) url tags;
        }
        // lib.optionalAttrs (cfg.brain.tokenFile != null) { credential = brainCredential; }
        // lib.optionalAttrs (cfg.brain.readTokenFile != null) { readCredential = brainReadCredential; }
        // lib.optionalAttrs (cfg.brain.taskTokenFile != null) { taskCredential = brainTaskCredential; }
        // lib.optionalAttrs (cfg.brain.notesTokenFile != null) {
          notesCredential = brainNotesCredential;
          inherit (cfg.brain) noteTags;
        }
        // lib.optionalAttrs (cfg.brain.reviewsTokenFile != null) { reviewsCredential = brainReviewsCredential; };
    }
    // lib.optionalAttrs (cfg.hubSocket != null) { inherit (cfg) hubSocket; }
    // lib.optionalAttrs (cfg.agentHub != null) {
      agentHub = {
        inherit (cfg.agentHub) url steer allowCleartext;
        tokenFile = "/run/credentials/edwind.service/${agentHubCredential}";
      };
    }
  );

  httpsOrLoopback =
    url:
    lib.hasPrefix "https://" url
    || lib.any (h: lib.hasPrefix h url) [
      "http://localhost"
      "http://127.0.0.1"
      "http://[::1]"
    ];
  validAgentHubUrl =
    hub:
    let
      parts = builtins.match "(https?)://([a-zA-Z0-9.-]+|\\[[a-fA-F0-9:]+])(:([0-9]{1,5}))?(/[^?#[:space:]]*)?" hub.url;
      host = builtins.elemAt parts 1;
      port = builtins.elemAt parts 3;
      octet = "(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
      loopback = host == "localhost" || host == "[::1]" || builtins.match "127([.]${octet}){3}" host != null;
    in
    parts != null
    && (port == null || lib.toIntBase10 port <= 65535)
    && (builtins.head parts == "https" || hub.allowCleartext || loopback);
  isName = n: builtins.match "[a-z0-9-]{1,32}" n != null;

  front = cfg.front;
  isIPv4 = a: builtins.match "[0-9]{1,3}(\\.[0-9]{1,3}){3}" a != null;
  frontJson = json.generate "edwin-front.json" {
    listen =
      if isIPv4 front.address then
        "${front.address}:${toString front.port}"
      else
        "[${front.address}]:${toString front.port}";
    inherit (front) publicOrigin trustedProxy webRoot;
    proxySecretFile = "/run/credentials/edwin-front.service/proxy-secret";
    editSocket = cfg.socket;
  };
in
{
  options.services.edwind = {
    enable = mkEnableOption "edwind, Edwin's text daemon, as a system service";

    package = mkOption {
      type = types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.edwind;
      defaultText = lib.literalExpression "edwin.packages.\${system}.edwind";
      description = "The edwind package.";
    };

    user = mkOption {
      type = types.str;
      description = "The user edwind runs as and writes the notes as; an existing user with a home.";
    };

    socket = mkOption {
      type = types.str;
      default = "/run/edwind/edit.sock";
      readOnly = true;
      description = "The socket edwind listens on (mode 0700 directory, the user's only). Clients read it from here.";
    };

    notesDir = mkOption {
      type = types.str;
      description = "The notes directory edwind owns.";
    };

    stateDir = mkOption {
      type = types.str;
      default = "${home}/.local/state/edwin/edwind";
      defaultText = lib.literalExpression ''"''${home}/.local/state/edwin/edwind"'';
      description = "Journals, snapshots and the image log. Losing it loses edits not yet saved to their files.";
    };

    configDir = mkOption {
      type = types.str;
      default = "${home}/.config/edwin";
      defaultText = lib.literalExpression ''"''${home}/.config/edwin"'';
      description = "Edwin's user configuration (init.scm and the like).";
    };

    host = mkOption {
      type = types.str;
      default = config.networking.hostName;
      defaultText = lib.literalExpression "config.networking.hostName";
      description = "The host name edwind reports to clients.";
    };

    logLevel = mkOption {
      type = types.enum [
        "error"
        "warn"
        "info"
        "debug"
      ];
      default = "info";
      description = "edwind's log level.";
    };

    memoryMiB = mkOption {
      type = types.ints.positive;
      default = 1024;
      description = "V8 heap limit for edwind (--max-old-space-size); MemoryMax is this plus 25%.";
    };

    writablePaths = mkOption {
      type = types.listOf types.str;
      default = [ "~" ];
      description = "Where edwind may write besides notesDir, stateDir and configDir. `~` is the user's home. ~/.ssh, ~/.config/systemd and ~/.local/share/systemd are never writable.";
    };

    readOnlyPaths = mkOption {
      type = types.listOf types.str;
      default = [ ];
      description = "More paths mounted read-only for edwind (a leading - ignores a missing one), such as another program's state under the home.";
    };

    hubSocket = mkOption {
      type = types.nullOr types.str;
      default = null;
      description = "A Workbench hub socket for processes (PTY sessions). Without it edwind runs, and processes report the hub unconfigured.";
    };

    agentHub = mkOption {
      default = null;
      description = "The Workbench hub for agent sessions. Without it agent sessions are not configured.";
      type = types.nullOr (types.submodule {
        options = {
          url = mkOption {
            type = types.str;
            description = ''
              HTTP or HTTPS URL of the agent hub, without credentials, query or fragment. Use a lowercase
              scheme, an ASCII hostname or IP literal, and at most five decimal digits for a port. Unlike
              the daemon's URL parser, the module does not normalize alternative loopback spellings.
            '';
          };
          tokenFile = mkOption {
            type = types.path;
            description = "Root-readable runtime path outside the Nix store, loaded as the credential ${agentHubCredential}.";
          };
          steer = mkOption {
            type = types.bool;
            default = false;
            description = "Allow every client admitted to edwind to steer sessions, including answering permission questions.";
          };
          allowCleartext = mkOption {
            type = types.bool;
            default = false;
            description = ''
              Required for plain HTTP unless the URL host is exactly localhost, [::1], or a dotted-decimal
              address in 127.0.0.0/8 with no leading zeros. Enable only on an encrypted private network.
            '';
          };
        };
      });
    };

    models = {
      anthropic = {
        apiKeyFile = mkOption {
          type = types.nullOr types.path;
          default = null;
          description = "Root-readable Anthropic key file, loaded as the credential anthropic-api-key.";
        };
        baseUrl = mkOption {
          type = types.str;
          default = "https://api.anthropic.com";
          description = "https, or http to loopback; the credential is bound to this origin.";
        };
      };
      openai = {
        apiKeyFile = mkOption {
          type = types.nullOr types.path;
          default = null;
          description = "Root-readable key file for an OpenAI-compatible backend, loaded as openai-api-key.";
        };
        baseUrl = mkOption {
          type = types.nullOr types.str;
          default = null;
          description = "Base URL of the OpenAI-compatible backend; https, or http to loopback.";
        };
      };
      tiers = mkOption {
        type = types.attrsOf types.str;
        default = {
          default = "claude-opus-5-5";
          quick = "claude-haiku-5-5";
        };
        description = "Model names by tier (R12.6).";
      };
    };

    brain = {
      url = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "http://10.100.0.2:7676";
        description = ''
          Where brain listens. Plain http is sent only to an address of this host. With `tokenFile`, edwind
          is the note projector; with `readTokenFile`, Edwin finds and opens brain's nodes and shows its
          agenda through it; with `taskTokenFile`, Edwin adds and changes brain's tasks through it;
          with `notesTokenFile`, Edwin adds and changes notes held in brain; with `reviewsTokenFile`, a review
          client reads brain's flashcards and reviews and adds reviews.
        '';
      };
      tokenFile = mkOption {
        type = types.nullOr types.path;
        default = null;
        description = ''
          Root-readable file holding the projector's brain token. When set, edwind tells brain what each
          Markdown note file holds (its ids, titles and links, never its text) as the file changes. One edwind
          projects a notes directory.
        '';
      };
      readTokenFile = mkOption {
        type = types.nullOr types.path;
        default = null;
        description = ''
          Root-readable file holding a read-only brain token (brain's `readOnly`). When set, the brain-titles,
          brain-node, brain-agenda and brain-tasks commands answer, so a frame can find a node by name, open
          it and show the agenda, and edwind follows brain's feed of changes with it while a frame shows the
          agenda (brain-tasks-follow). What the token is cleared for is what every process that can open
          edwind's socket can read.
        '';
      };
      taskTokenFile = mkOption {
        type = types.nullOr types.path;
        default = null;
        description = ''
          Root-readable file holding a brain token for tasks (brain's `tasks`: taken on the task routes only).
          When set, the brain-task-add and brain-task-set commands answer, so a frame can add a task and
          change one. Every process that can open edwind's socket can then add, change, close and confirm tasks
          as the token's actor, with its trust, under the tags it is cleared for; it cannot delete one.
        '';
      };
      notesTokenFile = mkOption {
        type = types.nullOr types.path;
        default = null;
        description = ''
          Root-readable file holding a brain token for held notes. When set, the brain-note-add and
          brain-note-set commands answer. Every process that can open edwind's socket can then add and
          change held notes as the token's actor, with its trust, under the tags it is cleared for.
        '';
      };
      reviewsTokenFile = mkOption {
        type = types.nullOr types.path;
        default = null;
        description = ''
          Root-readable file holding a brain token for card reviews (brain's `reviews`: taken on GET /v1/decks,
          GET /v1/cards, GET /v1/reviews and POST /v1/reviews only). When set, the brain-reviews-add command
          answers, and brain-decks, brain-cards and brain-reviews read with this token instead of the read token
          (without either, they do not answer). Every process that can open edwind's socket can then read the
          cards and reviews the token is cleared for and add reviews as the token's actor.
        '';
      };
      noteTags = mkOption {
        type = types.listOf types.str;
        default = [ ];
        description = "Default brain tags for newly created held notes. With none, every client of brain can read the notes.";
      };
      tags = mkOption {
        type = types.listOf types.str;
        default = [ ];
        example = [ "roam" ];
        description = "The brain tags of every note projected, beside each note's own Markdown tags: a tag brain hides keeps the notes to the tokens cleared for it. With none, every client of brain can read the notes' titles and links.";
      };
    };

    credentials = mkOption {
      default = { };
      description = "More LoadCredential entries, readable from Scheme only as (credential \"name\") handles bound to origin.";
      type = types.attrsOf (
        types.submodule {
          options = {
            file = mkOption {
              type = types.path;
              description = "Root-readable secret file.";
            };
            origin = mkOption {
              type = types.str;
              description = "The only origin (scheme://host[:port]) http-request may send this credential to.";
            };
          };
        }
      );
    };

    # edwin-front (server/front.mts): edwin-web and /edit on an origin of its own, for a browser behind an
    # authenticating reverse proxy. It holds wb-web's floor: only trustedProxy, only with the proxy's secret
    # header, only the public origin's Host, and an exact Origin on every upgrade. A frame runs Scheme as the
    # edwind user, so the proxy in front must authenticate.
    front = {
      enable = mkEnableOption "edwin-front, Edwin in a browser on its own origin behind an authenticating proxy";

      address = mkOption {
        type = types.str;
        example = "10.100.0.2";
        description = "The address edwin-front listens on; the proxy reaches it there.";
      };

      port = mkOption {
        type = types.port;
        default = 8091;
        description = "The port edwin-front listens on.";
      };

      publicOrigin = mkOption {
        type = types.str;
        example = "https://edwin.example.org";
        description = "The origin browsers use (scheme://host[:port], no path); Host and Origin must match it.";
      };

      trustedProxy = mkOption {
        type = types.str;
        example = "10.100.0.1";
        description = "The only peer address edwin-front answers.";
      };

      proxySecretFile = mkOption {
        type = types.path;
        description = "Root-readable file holding the secret (at least 32 bytes) the proxy sends as X-Edwin-Proxy-Secret.";
      };

      webRoot = mkOption {
        type = types.path;
        default = self.packages.${pkgs.stdenv.hostPlatform.system}.edwin-web;
        defaultText = lib.literalExpression "edwin.packages.\${system}.edwin-web";
        description = "The edwin-web tree served at /.";
      };

      firewall.interface = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = "wg0";
        description = "When set, accept the port on this interface from trustedProxy only (iptables).";
      };
    };
  };

  config = mkIf cfg.enable (mkMerge [
    {
      assertions = [
        {
          assertion = lib.all (p: p == "~" || lib.hasPrefix "~/" p || lib.hasPrefix "/" p) cfg.writablePaths;
          message = "services.edwind.writablePaths: entries must be absolute or start with ~.";
        }
        {
          assertion =
            httpsOrLoopback cfg.models.anthropic.baseUrl
            && (cfg.models.openai.baseUrl == null || httpsOrLoopback cfg.models.openai.baseUrl)
            && lib.all (c: httpsOrLoopback c.origin) (lib.attrValues cfg.credentials);
          message = "services.edwind.models.*.baseUrl and credentials.*.origin must be https, or http to loopback.";
        }
        {
          assertion =
            cfg.brain.url == null
            || !(
              cfg.credentials ? ${brainCredential}
              || cfg.credentials ? ${brainReadCredential}
              || cfg.credentials ? ${brainTaskCredential}
              || cfg.credentials ? ${brainNotesCredential}
              || cfg.credentials ? ${brainReviewsCredential}
            );
          message = "services.edwind.credentials: ${brainCredential}, ${brainReadCredential}, ${brainTaskCredential}, ${brainNotesCredential} and ${brainReviewsCredential} are brain's when services.edwind.brain.url is set.";
        }
        {
          assertion =
            cfg.brain.url == null
            || cfg.brain.tokenFile != null
            || cfg.brain.readTokenFile != null
            || cfg.brain.taskTokenFile != null
            || cfg.brain.notesTokenFile != null
            || cfg.brain.reviewsTokenFile != null;
          message = "services.edwind.brain.url needs brain.tokenFile (to project notes), brain.readTokenFile (to read), brain.taskTokenFile (to write tasks), brain.notesTokenFile (to write held notes) or brain.reviewsTokenFile (to read cards and write reviews).";
        }
        {
          assertion = lib.all isName (lib.attrNames cfg.credentials);
          message = "services.edwind.credentials: names must match ^[a-z0-9-]{1,32}$.";
        }
      ];

      environment.etc."edwind/edit.json".source = editJson;

      # The state and config directories exist before the unit starts (R14.10); the parents are the user's, left
      # as they are when present. Each parent is named: one that tmpfiles makes implicitly is root's, and
      # tmpfiles then refuses the path below it, in a home that has no ~/.local/state/edwin yet.
      systemd.tmpfiles.rules =
        map (d: "d ${d} - ${cfg.user} ${userCfg.group} -") (
          pinnedPaths
          ++ [
            "${home}/.local/state"
            "${home}/.local/state/edwin"
          ]
        )
        ++ map (d: "d ${d} 0700 ${cfg.user} ${userCfg.group} -") (
          refusePaths
          ++ [
            cfg.stateDir
            cfg.configDir
          ]
        );

      # R14.10, R14.11, R15.3. It restarts on its own at a deploy; clients reconnect (R15.8). Edits and the image
      # log are on disk before they are acknowledged, so a restart loses nothing.
      systemd.services.edwind = {
        description = "edwind, Edwin's text daemon";
        wantedBy = [ "multi-user.target" ];
        stopIfChanged = false;
        restartTriggers = [ editJson ];
        startLimitIntervalSec = 0;
        environment.EDWIND_MEMORY_MIB = toString cfg.memoryMiB;
        serviceConfig = {
          Type = "exec";
          ExecStart = "${cfg.package}/bin/edwind --config /etc/edwind/edit.json";
          User = cfg.user;
          Group = userCfg.group;
          UMask = "0077";
          RuntimeDirectory = "edwind";
          RuntimeDirectoryMode = "0700";
          # edwind is TypeScript that Node strips at load; the compile cache keeps the stripped code, so only the
          # first start after a deploy pays for it.
          CacheDirectory = "edwind";
          CacheDirectoryMode = "0700";
          Environment = [ "NODE_COMPILE_CACHE=%C/edwind" ];
          LoadCredential = credentials;
          Restart = "always";
          RestartPreventExitStatus = mkIf (cfg.agentHub != null) 73;
          RestartSec = 1;
          TimeoutStopSec = 10;
          OOMScoreAdjust = 100;
          MemoryMax = "${toString (cfg.memoryMiB * 5 / 4)}M";
          # The server runs on a worker thread whose stack launch.mts sizes itself (32 MiB); the limit only has to
          # admit that thread's stack.
          LimitSTACK = "64M";

          NoNewPrivileges = true;
          PrivateTmp = true;
          PrivateDevices = true;
          ProtectSystem = "strict";
          # The home plus writable paths outside it; the more specific mounts below win inside the home.
          ReadWritePaths = lib.unique (
            [
              home
              cfg.notesDir
              cfg.stateDir
              cfg.configDir
            ]
            ++ lib.filter (p: !(lib.hasPrefix "${home}/" p) && p != home) writable
          );
          ReadOnlyPaths = refusePaths ++ cfg.readOnlyPaths;
          BindPaths = pinnedPaths;
          InaccessiblePaths = [ "-/run/user" ];
          RestrictAddressFamilies = [
            "AF_UNIX"
            "AF_INET"
            "AF_INET6"
          ];
          LockPersonality = true;
          RestrictRealtime = true;
          RestrictNamespaces = true;
          RestrictSUIDSGID = true;
          SystemCallArchitectures = "native";
          ProtectClock = true;
          ProtectHostname = true;
          ProtectKernelTunables = true;
          ProtectKernelModules = true;
          ProtectKernelLogs = true;
          ProtectControlGroups = true;
          CapabilityBoundingSet = "";
          # No MemoryDenyWriteExecute: V8's JIT needs it.
        };
      };
    }

    (mkIf (cfg.agentHub != null) {
      assertions = [
        {
          assertion = !(cfg.credentials ? ${agentHubCredential});
          message = "services.edwind.credentials: ${agentHubCredential} is reserved when services.edwind.agentHub is set.";
        }
        {
          assertion =
            let
              tokenFile = toString cfg.agentHub.tokenFile;
            in
            !builtins.hasContext tokenFile && !(lib.path.hasPrefix (/. + builtins.storeDir) (/. + tokenFile));
          message = "services.edwind.agentHub.tokenFile must be a runtime path outside the Nix store.";
        }
        {
          assertion = validAgentHubUrl cfg.agentHub;
          message = "services.edwind.agentHub.url must be an HTTP or HTTPS URL; plain HTTP outside loopback requires allowCleartext.";
        }
      ];
    })

    (mkIf front.enable {
      assertions = [
        {
          assertion = builtins.match "https://[^/?#]+" front.publicOrigin != null;
          message = "services.edwind.front.publicOrigin must be https://host[:port] with no path.";
        }
        {
          assertion = front.firewall.interface == null || (isIPv4 front.address && isIPv4 front.trustedProxy);
          message = "services.edwind.front.firewall needs an IPv4 address and trustedProxy.";
        }
        {
          assertion = front.firewall.interface == null || !config.networking.nftables.enable;
          message = "services.edwind.front.firewall uses networking.firewall.extraCommands (iptables); port it before enabling networking.nftables.";
        }
      ];

      networking.firewall.extraCommands = mkIf (front.firewall.interface != null) ''
        iptables -A nixos-fw -i ${lib.escapeShellArg front.firewall.interface} -s ${lib.escapeShellArg front.trustedProxy} -d ${lib.escapeShellArg front.address} -p tcp --dport ${toString front.port} -j nixos-fw-accept
      '';

      # A restart closes open editors with 1012 and the page reconnects; edwind keeps every buffer.
      systemd.services.edwin-front = {
        description = "edwin-front, Edwin in a browser on its own origin";
        wantedBy = [ "multi-user.target" ];
        wants = [
          "edwind.service"
          "network-online.target"
        ];
        after = [
          "edwind.service"
          "network-online.target"
        ];
        restartTriggers = [ frontJson ];
        # The address may come up after the unit (a WireGuard interface): it retries until it can bind.
        startLimitIntervalSec = 0;
        serviceConfig = {
          Type = "exec";
          ExecStart = "${cfg.package}/bin/edwin-front --config ${frontJson}";
          # The user edwind runs as: /run/edwind is that user's only.
          User = cfg.user;
          Group = userCfg.group;
          UMask = "0077";
          LoadCredential = [ "proxy-secret:${front.proxySecretFile}" ];
          Restart = "always";
          RestartSec = 1;
          MemoryMax = "512M";

          # Packets to and from any address but the proxy's are dropped before edwin-front sees them.
          IPAddressDeny = "any";
          IPAddressAllow = [ front.trustedProxy ];
          NoNewPrivileges = true;
          PrivateTmp = true;
          PrivateDevices = true;
          ProtectSystem = "strict";
          ProtectHome = true;
          RestrictAddressFamilies = [
            "AF_UNIX"
            "AF_INET"
            "AF_INET6"
          ];
          LockPersonality = true;
          RestrictRealtime = true;
          RestrictNamespaces = true;
          RestrictSUIDSGID = true;
          SystemCallArchitectures = "native";
          ProtectClock = true;
          ProtectHostname = true;
          ProtectKernelTunables = true;
          ProtectKernelModules = true;
          ProtectKernelLogs = true;
          ProtectControlGroups = true;
          ProtectProc = "invisible";
          ProcSubset = "pid";
          CapabilityBoundingSet = "";
          # No MemoryDenyWriteExecute: V8's JIT needs it.
        };
      };
    })
  ]);
}
