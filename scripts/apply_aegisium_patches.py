import os, json, shutil, sys

src_dir = sys.argv[1]
branding_dir = sys.argv[2]
builtin_ui_dir = sys.argv[3]

for grd_name in ["chromium_strings.grd", "generated_resources.grd"]:
    grd = os.path.join(src_dir, "chrome", "app", grd_name)
    if os.path.exists(grd):
        with open(grd, "r", encoding="utf-8") as f:
            txt = f.read()
        txt = txt.replace("Ungoogled Chromium", "Aegisium").replace("Chromium", "Aegisium")
        with open(grd, "w", encoding="utf-8") as f:
            f.write(txt)

ico_src = os.path.join(branding_dir, "aegisium.ico")
win_theme_dir = os.path.join(src_dir, "chrome", "app", "theme", "chromium", "win")
if os.path.exists(ico_src) and os.path.exists(win_theme_dir):
    for target in ["chromium.ico", "app_list.ico", "incognito.ico"]:
        dst = os.path.join(win_theme_dir, target)
        if os.path.exists(dst):
            shutil.copyfile(ico_src, dst)

dst_ui = os.path.join(src_dir, "chrome", "browser", "resources", "aegisium_core")
if os.path.exists(builtin_ui_dir):
    shutil.copytree(builtin_ui_dir, dst_ui, dirs_exist_ok=True)
    manifest_file = os.path.join(dst_ui, "manifest.json")
    if os.path.exists(manifest_file):
        with open(manifest_file, "r", encoding="utf-8") as f:
            m = json.load(f)
        m["externally_connectable"] = {"matches": ["chrome://settings/*"]}
        with open(manifest_file, "w", encoding="utf-8") as f:
            json.dump(m, f, indent=2)

comp_loader = os.path.join(src_dir, "chrome", "browser", "extensions", "component_loader.cc")
if os.path.exists(comp_loader):
    with open(comp_loader, "r", encoding="utf-8") as f:
        cc = f.read()
    hook = '''
  // Aegisium built-in security & vault engine (hidden from chrome://extensions)
  base::FilePath aegisium_dir;
  if (base::PathService::Get(base::DIR_EXE, &aegisium_dir)) {
    AddComponentFromDir(aegisium_dir.AppendASCII("aegisium_core"));
  }
'''
    target = "void ComponentLoader::AddDefaultComponentExtensions("
    idx = cc.find(target)
    if idx != -1 and "aegisium_core" not in cc:
        brace = cc.find("{", idx)
        cc = cc[:brace+1] + "\n" + hook + cc[brace+1:]
        with open(comp_loader, "w", encoding="utf-8") as f:
            f.write(cc)

basic_page = os.path.join(src_dir, "chrome", "browser", "resources", "settings", "basic_page", "basic_page.html")
if os.path.exists(basic_page):
    with open(basic_page, "r", encoding="utf-8") as f:
        bp = f.read()
    aegisium_section = '''
      <settings-section page-title="Aegisium Security &amp; Vault" section="aegisium">
        <div class="cr-row first">
          <div class="flex cr-padded-text">
            <div>Encrypted Vault &amp; Browser Migration</div>
            <div class="secondary">Local Argon2id + ChaCha20-Poly1305 password vault, 2FA TOTP, Passkeys, and Firefox/Chrome importer</div>
          </div>
          <cr-button onclick="window.open('chrome-extension://' + (window.AEGISIUM_EXT_ID || '') + '/options.html', '_blank')">
            Open Vault &amp; Migration
          </cr-button>
        </div>
        <div class="cr-row">
          <div class="flex cr-padded-text">
            <div>Browser Identity &amp; ClickFix Protection</div>
            <div class="secondary">Active User-Agent compatibility switcher, clipboard hijack guard, and typosquat shield</div>
          </div>
          <cr-button onclick="window.open('chrome-extension://' + (window.AEGISIUM_EXT_ID || '') + '/popup.html', '_blank')">
            Configure Shields
          </cr-button>
        </div>
      </settings-section>
'''
    if "Aegisium Security &amp; Vault" not in bp and "<settings-section" in bp:
        bp = bp.replace("<settings-section", aegisium_section + "\n      <settings-section", 1)
        with open(basic_page, "w", encoding="utf-8") as f:
            f.write(bp)

clip_cc = os.path.join(src_dir, "third_party", "blink", "renderer", "modules", "clipboard", "clipboard_writer.cc")
if os.path.exists(clip_cc):
    with open(clip_cc, "r", encoding="utf-8") as f:
        code = f.read()
    guard = '''
  // Aegisium native ClickFix / FileFix clipboard guard
  String plain_check = text.LowerCase();
  if ((plain_check.Contains("powershell") || plain_check.Contains("mshta") ||
       plain_check.Contains("cmd.exe") || plain_check.Contains("curl ")) &&
      (plain_check.Contains("-enc") || plain_check.Contains("http") || plain_check.Contains("iex"))) {
    return;
  }
'''
    sig = "void ClipboardWriter::WriteText(const String& text) {"
    if sig in code and "Aegisium native ClickFix" not in code:
        code = code.replace(sig, sig + "\n" + guard, 1)
        with open(clip_cc, "w", encoding="utf-8") as f:
            f.write(code)

# Place Side Panel button on the far left of ToolbarView (before Back button, matching Firefox)
toolbar_cc = os.path.join(src_dir, "chrome", "browser", "ui", "views", "toolbar", "toolbar_view.cc")
if os.path.exists(toolbar_cc):
    with open(toolbar_cc, "r", encoding="utf-8") as f:
        code = f.read()
    if "back_ = AddChildView" in code and "side_panel_container_" in code:
        code = code.replace("back_ = AddChildView", "if (side_panel_container_) AddChildView(std::move(side_panel_container_));\n  back_ = AddChildView")
        with open(toolbar_cc, "w", encoding="utf-8") as f:
            f.write(code)

# Hide native SidePanel top title header for sleek Firefox-style rail layout
sp_coord = os.path.join(src_dir, "chrome", "browser", "ui", "views", "side_panel", "side_panel_coordinator.cc")
if os.path.exists(sp_coord):
    with open(sp_coord, "r", encoding="utf-8") as f:
        code = f.read()
    if "CreateHeader()" in code:
        code = code.replace("header->SetVisible(true);", "header->SetVisible(false);")
        with open(sp_coord, "w", encoding="utf-8") as f:
            f.write(code)
