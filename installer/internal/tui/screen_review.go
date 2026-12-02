package tui

import (
	"fmt"
	"path/filepath"
	"strconv"
	"strings"

	tea "charm.land/bubbletea/v2"
	"charm.land/huh/v2"
	"charm.land/lipgloss/v2"

	"github.com/projectachilles/ProjectAchilles/installer/internal/clerkkey"
	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/oidccheck"
)

// reviewScreen shows every answer (secrets masked) and, once the admin
// confirms, writes deploy.config.env (mode 0600). It is the wizard's only
// point of no return: nothing before it changes the server.
type reviewScreen struct {
	s      *shared
	form   *huh.Form
	ok     bool
	scroll scroller

	problems []config.Problem
	writeErr error
}

func newReview(s *shared) *reviewScreen { return &reviewScreen{s: s} }

func (r *reviewScreen) Title() string { return "Review" }

func (r *reviewScreen) Help() string {
	h := "←/→ choose · enter confirm · esc back · ctrl+c quit"
	if r.scroll.scrollable() {
		h = "↑/↓ scroll · " + h
	}
	return h
}

func (r *reviewScreen) Init() tea.Cmd {
	r.writeErr = nil
	r.problems = r.s.cfg.Validate()
	r.ok = true
	r.scroll = scroller{}
	var cmd tea.Cmd
	r.form, cmd = r.s.newForm(huh.NewGroup(
		huh.NewConfirm().
			Title("Write the settings and install?").
			Description("Nothing has been written yet. Yes saves " + filepath.Base(r.s.deps.ConfigPath) + " and starts the install.").
			Affirmative("Yes, install").
			Negative("Go back").
			Value(&r.ok),
	))
	r.layout()
	return cmd
}

// installerBin is where install-onprem.sh puts the binary.
func (r *reviewScreen) installerBin() string {
	return filepath.Join(r.s.deps.RepoRoot, "achilles-installer")
}

// commandLines is the unattended equivalent, split with shell line
// continuations to fit width.
func (r *reviewScreen) commandLines(width int) []string {
	return shellLines([]string{"sudo", r.installerBin(), "install", "--config", r.s.deps.ConfigPath, "--yes"}, width)
}

// shellLines packs words into lines of at most width cells, ending every
// line but the last with " \" and indenting continuations by two spaces,
// so the result still pastes as one command.
func shellLines(words []string, width int) []string {
	var lines []string
	cur := ""
	for _, w := range words {
		switch {
		case cur == "":
			cur = w
		case lipgloss.Width(cur+" "+w+" \\") <= width:
			cur += " " + w
		default:
			lines = append(lines, cur+" \\")
			cur = "  " + w
		}
	}
	return append(lines, cur)
}

func (r *reviewScreen) rows() []string {
	t := r.s.theme
	c := r.s.cfg
	const labelW = 14
	var out []string
	row := func(label, val string) {
		out = append(out, t.Muted.Render(fmt.Sprintf("%-*s", labelW, label))+val)
	}

	server := c.AchillesDomain
	if ip := strings.Trim(c.CaddyBindIP, "[]"); ip != "" {
		server += " → " + ip
	}
	if c.LANSubnets != "" {
		server += " · LAN " + c.LANSubnets
	}
	row("Server", server)
	if c.HostsEntry {
		row("", "adds an /etc/hosts entry for it on this server")
	}

	switch c.TLSMode {
	case "achilles-ca":
		ip := "no IP addresses"
		if c.CAIncludeIP {
			ip = "IP allowed"
		}
		v := "ProjectAchilles CA · zone " + c.CAZone + " · " + ip
		row("Certificates", v)
		if c.CARotate {
			row("", t.Warn.Render("! rotate the root CA: every endpoint must re-trust it"))
		}
	case "byo":
		row("Certificates", "Your certificate: deploy/caddy/certs/cert.pem + key.pem")
	case "acme-dns":
		row("Certificates", "Let's Encrypt DNS-01 via "+c.CaddyDNSProvider+" · "+c.ACMEEmail)
		row("", "DNS API token "+mask(c.CaddyDNSToken))
	case "internal":
		row("Certificates", "Caddy internal CA (distribute its root yourself)")
	default:
		row("Certificates", "Let's Encrypt HTTP-01 · "+c.ACMEEmail)
	}

	if c.IsOIDC() {
		row("Sign-in", "Your identity provider (OIDC) · "+orDefault(c.OIDCProviderName, "your organization"))
		row("", "issuer "+c.OIDCIssuer)
		row("", "client ID "+c.OIDCClientID)
		row("", "client secret "+maskOIDCSecret(c.OIDCClientSecret))
		switch c.OIDCTokenAuthMethod {
		case "":
		case "post":
			row("", "token auth method post (secret in the request body)")
		default:
			row("", "token auth method "+shownValue(c.OIDCTokenAuthMethod))
		}
		row("", "redirect URI to register at the provider:")
		// From column 0, never cut: the admin types it into the provider.
		out = append(out, hardBreak(oidccheck.RedirectURI(c.AchillesDomain), r.s.width)...)
		if c.OIDCCACertFile != "" {
			row("", "CA file "+c.OIDCCACertFile)
		}
		// The role map, broken after a comma (never inside a pair, never cut)
		// to the value column's width.
		for _, part := range breakAfterCommas("role map ", shownValue(orDefault(c.OIDCRoleMap, config.DefaultOIDCRoleMap)), max(r.s.width-labelW, 10)) {
			row("", part)
		}
		// The settings no screen asks for, when set.
		for _, s := range [][2]string{
			{"organization id", c.OIDCOrgID}, {"role claim", c.OIDCRoleClaim}, {"scopes", c.OIDCScopes},
			{"logout", c.OIDCLogout}, {"session idle minutes", c.OIDCSessionIdleMinutes},
			{"session max hours", c.OIDCSessionMaxHours}, {"revalidate minutes", c.OIDCRevalidateMinutes},
		} {
			if s[1] != "" {
				row("", s[0]+" "+shownValue(s[1]))
			}
		}
	} else {
		clerk := "(not set)"
		if k, err := clerkkey.DecodePublishable(c.ClerkPublishableKey); err == nil {
			env := "development"
			if k.Live {
				env = "production"
			}
			clerk = fmt.Sprintf("%s key for %s (%s)", c.ClerkPublishableKey[:8], k.FAPIHost, env)
		}
		row("Clerk", clerk)
		row("", "secret key "+mask(c.ClerkSecretKey))
		if c.AdminEmail != "" {
			row("", "first admin "+c.AdminEmail+" (invited after the install)")
		}
	}

	if c.ESMode == "cloud" {
		row("Analytics", "Elastic Cloud · "+c.ElasticsearchCloudID)
		row("", "API key "+mask(c.ElasticsearchAPIKey))
	} else {
		seed := "no"
		if c.SeedES == "true" {
			seed = "yes"
		}
		row("Analytics", "Self-hosted Elasticsearch · demo data: "+seed)
	}

	row("Organisation", orDefault(c.OrganizationName, "(none: reports say \"All organizations\")"))
	row("Test library", c.TestsRepoURL+" ("+c.TestsRepoBranch+")")
	token := "none"
	if c.GithubToken != "" {
		token = mask(c.GithubToken)
	}
	row("", "GitHub token "+token)

	if c.SessionSecret == "" && c.EncryptionSecret == "" && c.CLIAuthSecret == "" {
		row("Secrets", "session, encryption, CLI: generated during the install")
	} else {
		gen := func(v string) string {
			if v == "" {
				return "(generated)"
			}
			return mask(v)
		}
		row("Secrets", "session "+gen(c.SessionSecret)+" · encryption "+gen(c.EncryptionSecret)+" · CLI "+gen(c.CLIAuthSecret))
	}
	row("Settings file", r.s.deps.ConfigPath+" (mode 600)")
	return out
}

// offScreenKeys are the settings no wizard screen asks for.
var offScreenKeys = map[string]bool{
	"OIDC_SCOPES": true, "OIDC_ROLE_CLAIM": true, "OIDC_ORG_ID": true, "OIDC_LOGOUT": true,
	"OIDC_SESSION_IDLE_MINUTES": true, "OIDC_SESSION_MAX_HOURS": true, "OIDC_REVALIDATE_MINUTES": true,
	"OIDC_TOKEN_AUTH_METHOD": true,
}

// offScreenFix says how to fix a problem in an offScreenKeys setting.
const offScreenFix = "This setting is not on any screen: edit deploy.config.env, or after installing use achilles-installer auth set."

// shownValue makes a value read from deploy.config.env safe to print: every
// character outside printable ASCII written as a Go escape, capped.
// breakAfterCommas lays out prefix + a comma-separated list (the role map)
// in lines of at most width characters: a line breaks after a comma (or
// after prefix) when the next pair does not fit, never inside a pair; only
// a pair longer than a whole line is broken, where the line ends, at
// character boundaries (hardBreak). Nothing is added or cut: the lines join
// back to the text.
func breakAfterCommas(prefix, value string, width int) []string {
	width = max(width, 1)
	words := []string{prefix}
	for i, pair := range strings.Split(value, ",") {
		if i > 0 {
			words[len(words)-1] += ","
		}
		words = append(words, pair)
	}
	var out []string
	cur := ""
	for _, w := range words {
		switch {
		case lipgloss.Width(cur+w) <= width:
			cur += w
		case lipgloss.Width(w) <= width:
			out, cur = append(out, cur), w
		default: // longer than a line: broken where the line ends, never cut
			parts := hardBreak(cur+w, width)
			out, cur = append(out, parts[:len(parts)-1]...), parts[len(parts)-1]
		}
	}
	return append(out, cur)
}

// ShownValue is shownValue for the day-2 commands' output.
func ShownValue(v string) string { return shownValue(v) }

func shownValue(v string) string {
	r, cut := []rune(v), false
	if len(r) > 200 {
		r, cut = r[:200], true
	}
	q := strconv.QuoteToASCII(string(r))
	q = q[1 : len(q)-1]
	if cut {
		q += "..."
	}
	return q
}

// fixed is the body text below the scrolled rows.
func (r *reviewScreen) fixed() string {
	t := r.s.theme
	w := r.s.width - 2
	var b strings.Builder
	if len(r.problems) > 0 {
		var onScreen, offScreen []config.Problem
		for _, p := range r.problems {
			if offScreenKeys[p.Key] {
				offScreen = append(offScreen, p)
			} else {
				onScreen = append(onScreen, p)
			}
		}
		if len(onScreen) > 0 {
			b.WriteString(t.bad("These settings are incomplete; go back (esc) and fix them:") + "\n")
			for _, p := range onScreen {
				b.WriteString("  " + t.Fail.Render(p.Key) + ": " + p.Message + "\n")
			}
		}
		if len(offScreen) > 0 {
			b.WriteString(t.bad(wrap(offScreenFix, w)) + "\n")
			for _, p := range offScreen {
				b.WriteString("  " + t.Fail.Render(p.Key) + ": " + p.Message + "\n")
			}
		}
		return strings.TrimRight(b.String(), "\n")
	}
	b.WriteString(t.Muted.Render("Unattended equivalent, once this is saved:") + "\n")
	for _, l := range r.commandLines(w) {
		b.WriteString("  " + t.Code.Render(l) + "\n")
	}
	if r.writeErr != nil {
		b.WriteString("\n" + t.bad(wrap("Could not write "+r.s.deps.ConfigPath+": "+r.writeErr.Error(), w)) + "\n")
	}
	b.WriteString("\n" + r.form.View())
	return b.String()
}

// layout sizes the scrolled rows to what the fixed part leaves.
func (r *reviewScreen) layout() {
	fixed := strings.Count(r.fixed(), "\n") + 1
	avail := r.s.height - fixed - 1 // the blank (or scroll hint) line below the rows
	r.scroll.setLines(r.rows(), false)
	r.scroll.setHeight(max(avail, 3))
}

func (r *reviewScreen) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	if k, ok := msg.(tea.KeyPressMsg); ok {
		switch k.String() {
		case "up", "down", "pgup", "pgdown":
			r.scroll.key(k.String())
			return r, nil
		case "enter", "y", "n", "left", "right", "h", "l", "tab", "shift+tab":
			if len(r.problems) > 0 {
				return r, nil
			}
		}
	}
	if _, ok := msg.(tea.WindowSizeMsg); ok {
		defer r.layout()
	}
	completed, cmd := updateForm(r.form, msg)
	if !completed {
		return r, cmd
	}
	if !r.ok {
		return r, tea.Batch(cmd, goBack(r))
	}
	if err := r.s.cfg.Write(r.s.deps.ConfigPath); err != nil {
		again := r.Init() // a fresh confirm to try again
		r.writeErr = err
		r.layout()
		return r, tea.Batch(cmd, again)
	}
	return r, tea.Batch(cmd, done(r))
}

func (r *reviewScreen) View() tea.View {
	t := r.s.theme
	var b strings.Builder
	b.WriteString(r.scroll.view(r.s.width) + "\n")
	b.WriteString(t.Muted.Render(r.scroll.hint()) + "\n")
	b.WriteString(r.fixed())
	return tea.NewView(b.String())
}

// Apply has nothing left to do: the config was written on confirm.
func (r *reviewScreen) Apply(*config.Config) {}
