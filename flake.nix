{
  description = "Edwin: an Emacs-like editor with Evil keys and Markdown, scripted in its own Scheme, and edwind, its text daemon";

  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      edwind = pkgs.callPackage ./nix/edwind.nix { };
      # The tree-sitter grammars and query files of the languages scm/prog.scm declares (nix/grammars.nix).
      edwin-grammars = pkgs.callPackage ./nix/grammars.nix { };
      # Edwin on the desktop: edwin (terminal and window), edwin --daemon, edwinclient, edwin --web and edwind
      # (nix/edwin.nix).
      edwin = pkgs.callPackage ./nix/edwin.nix {
        inherit edwind edwin-web;
        grammars = edwin-grammars;
      };
      # The frame runtime a web page serves (nix/web.nix): Workbench serves it at /edwin/, edwin --web at /.
      edwin-web = pkgs.callPackage ./nix/web.nix { };
      edwin-embed = pkgs.callPackage ./nix/embed.nix { };
    in
    {
      packages.${system} = {
        default = edwin;
        inherit
          edwin
          edwind
          edwin-web
          edwin-embed
          edwin-grammars
          ;
      };

      # nix run .#edwin -- FILE (-g for a window, --daemon for the user's edwind); nix run .#edwind -- --config F.
      apps.${system} = {
        edwin = {
          type = "app";
          program = "${edwin}/bin/edwin";
        };
        edwind = {
          type = "app";
          program = "${edwind}/bin/edwind";
        };
        edwin-embed = {
          type = "app";
          program = "${edwin-embed}/bin/export-shared-html";
        };
      };

      # programs.edwin: the edwin package, edwind as a user service, EDITOR=edwin (nix/edwin-module.nix).
      nixosModules.edwin = import ./nix/edwin-module.nix self;
      # services.edwind: edwind as a system service, for clients such as Workbench (nix/edwind-module.nix).
      nixosModules.edwind = import ./nix/edwind-module.nix self;
      nixosModules.default = self.nixosModules.edwin;

      checks.${system} = import ./nix/checks.nix { inherit pkgs self; };

      devShells.${system}.default = pkgs.mkShell {
        inputsFrom = [ edwin ];
        packages = with pkgs; [
          clippy
          rustfmt
        ];
      };
    };
}
