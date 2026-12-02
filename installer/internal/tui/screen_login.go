package tui

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/huh/v2"
	"charm.land/lipgloss/v2"

	"github.com/projectachilles/ProjectAchilles/installer/internal/clerkkey"
	"github.com/projectachilles/ProjectAchilles/installer/internal/config"
	"github.com/projectachilles/ProjectAchilles/installer/internal/dnsclass"
	"github.com/projectachilles/ProjectAchilles/installer/internal/oidccheck"
	"github.com/projectachilles/ProjectAchilles/installer/internal/sysprobe"
)

// probeTimeout bounds the Frontend API reachability check.
const probeTimeout = 5 * time.Second

type loginStep int

const (
	loginMode        loginStep = iota // Clerk or your identity provider
	loginKeys                         // Clerk: publishable + secret key
	loginDNS                          // Clerk production keys: confirm Clerk's DNS records
	loginOIDC                         // OIDC: the provider's settings
	loginOIDCCheck                    // OIDC: reading the discovery document
	loginOIDCConfirm                  // OIDC: warnings, or an unreachable provider
)

// The sign-in modes the first step offers.
const (
	signInClerk = "clerk"
	signInOIDC  = "oidc"
)

// Texts of the OIDC discovery check.
const (
	untrustedProvider = "The provider's certificate is not trusted by this server. If it uses a private certificate authority, give that CA's certificate as the private CA file."
	// HostOnlyTrustMessage is the wizard's and the unattended install's
	// answer to sysprobe.ErrHostOnlyTrust.
	HostOnlyTrustMessage = "This server trusts the provider through a certificate authority installed on this server, which the console does not use. Give that CA's certificate as the private CA file."
	// UnknownStoreMessage is the wizard's and the unattended install's line
	// for sysprobe.Fetched.StoreUnknown.
	UnknownStoreMessage = "This server's certificate store layout is not known to the installer, so it could not check that the console will trust the provider's certificate. If the provider uses a private certificate authority, give its certificate as the private CA file."
	caFileDescription   = "a PEM file on this server, needed for any provider whose certificate authority is not a public one, even when this server already trusts it"
	unreachableProvider = "This server could not reach the provider now. The install can continue, but nobody can sign in until it can."
	postOnlyProvider    = "This provider wants the client secret in the request body; the installer set that."
	postCleared         = "This provider does not accept the client secret in the request body; the installer removed OIDC_TOKEN_AUTH_METHOD=post."
	// OldScriptMessage: the checkout's deploy script predates OIDC sign-in.
	OldScriptMessage = "This checkout's deploy script does not support identity-provider sign-in yet: upgrade first (achilles-installer upgrade)."
)

// loginScreen asks how people sign in: Clerk or the organization's own
// identity provider (OIDC).
//
// Clerk: clerkkey.CheckFit runs live: an error finding blocks Next, a
// warning doesn't. The decoded Frontend API host is probed for
// reachability (warn only).
//
// OIDC: each field is checked by config's rules; on submit the provider's
// discovery document is read and judged by oidccheck. A problem blocks, an
// unreachable provider asks before going on.
type loginScreen struct {
	s    *shared
	step loginStep
	form *huh.Form
	mode string // signInClerk | signInOIDC

	pk, sk    string
	admin     string // first admin's email (optional)
	attempted bool   // the admin pressed enter on the secret key
	dnsAnswer string // loginDNS: yes | later

	probeHost string // host the probe below belongs to
	probing   bool
	probeErr  error

	// OIDC answers. secret stays empty when the stored one is kept.
	name, issuer, clientID, secret, roleMap, caFile string
	problems                                        []string // blocking, shown under the form
	caCopy                                          bool     // the last check read the installed CA copy
	warnings                                        []string // loginOIDCConfirm
	unreachable                                     bool     // loginOIDCConfirm is about an unreachable provider
	post                                            bool     // the last check found a client_secret_post-only provider
	basicOnly                                       bool     // the last check found a client_secret_basic-only provider
	proceed                                         string   // loginOIDCConfirm: continue | back
	checkGen                                        int      // the discovery check an answer must belong to
	cancel                                          context.CancelFunc
}

type clerkProbeMsg struct {
	host string
	err  error
}

// discoveryMsg is a discovery check's answer; gen ties it to the check.
// usedCopy: the configured CA file was not there and the installed copy
// was read (sysprobe.ResolveCAFile). storeUnknown: whether the console
// trusts the provider's certificate could not be checked.
type discoveryMsg struct {
	gen          int
	body         []byte
	err          error
	usedCopy     bool
	storeUnknown bool
}

// CACopyNote is the line the wizard and the unattended install show when
// sysprobe.ResolveCAFile used the installed copy.
func CACopyNote(configured string) string {
	return "The configured CA file " + shownValue(configured) + " is not there; using the installed copy deploy/oidc/ca.pem."
}

func newLogin(s *shared) *loginScreen { return &loginScreen{s: s} }

// installedMode is the sign-in mode of the install in the checkout, read from
// its backend/.env (config.InstalledMode), and false when no install has run
// there, even when a deploy.config.env exists (a first install stopped
// before the engine ran leaves one). The wizard never switches the mode: a
// switch is achilles-installer auth's job, which first checks the install's
// organization data. Fresh install keeps the old backend/.env and data, so
// it counts as an existing install too.
func installedMode(s *shared) (string, bool) {
	if !s.installed {
		return "", false
	}
	return s.installedAs, true
}

// configMode is the sign-in mode deploy.config.env names ("" without one).
func configMode(s *shared) string {
	switch {
	case s.existing == nil:
		return ""
	case s.existing.IsOIDC():
		return signInOIDC
	default:
		return signInClerk
	}
}

// modeName is how a sign-in mode is named on screen.
func modeName(mode string) string {
	if mode == signInOIDC {
		return "your identity provider (OIDC)"
	}
	return "Clerk"
}

// choiceOffered: a new install whose deploy script can set up OIDC.
func (l *loginScreen) choiceOffered() bool {
	_, ok := installedMode(l.s)
	return !ok && l.s.scriptHasOIDC
}

// modeNote is the line above the form when the form is not the one the
// operator might expect: the config names another mode than the install
// has, or the checkout's script cannot set up OIDC. "" otherwise.
func (l *loginScreen) modeNote() string {
	mode, ok := installedMode(l.s)
	switch cm := configMode(l.s); {
	case ok && cm != "" && cm != mode:
		return fmt.Sprintf("This install signs in with %s, but deploy.config.env says %s: this screen follows the install.", modeName(mode), modeName(cm))
	case !ok && !l.s.scriptHasOIDC:
		return OldScriptMessage
	}
	return ""
}

// switchHint tells how to change an existing install's sign-in mode; "" on
// a new install.
func (l *loginScreen) switchHint() string {
	mode, ok := installedMode(l.s)
	if !ok {
		return ""
	}
	other := signInOIDC
	if mode == signInOIDC {
		other = signInClerk
	}
	t := l.s.theme
	out := t.Muted.Render(SwitchModeLead)
	for _, line := range shellLines(SwitchModeCommand(l.s.deps.RepoRoot, other), l.s.width-4) {
		out += "\n  " + t.Code.Render(line)
	}
	return out
}

// SwitchModeLead introduces SwitchModeCommand, in the wizard and the
// unattended install alike.
const SwitchModeLead = "To change how people sign in on this install, run:"

// SwitchModeCommand is the command that switches the install in repoRoot to
// mode, as words. Pasteable as it is, like Review's unattended equivalent:
// sudo and the binary's path (the binary is not on PATH).
func SwitchModeCommand(repoRoot, mode string) []string {
	return []string{"sudo", filepath.Join(repoRoot, "achilles-installer"), "auth", "set", "--mode", mode}
}

func (l *loginScreen) Title() string { return "Login" }

func (l *loginScreen) Help() string {
	switch l.step {
	case loginMode, loginDNS, loginOIDCConfirm:
		return "↑/↓ choose · enter next · esc back · ctrl+c quit"
	case loginOIDCCheck:
		return "esc back · ctrl+c quit"
	}
	return "enter next field · shift+tab previous · esc back · ctrl+c quit"
}

func (l *loginScreen) Init() tea.Cmd {
	c := l.s.cfg
	l.pk, l.sk, l.admin = c.ClerkPublishableKey, c.ClerkSecretKey, c.AdminEmail
	l.attempted = false
	l.mode = signInClerk
	if c.IsOIDC() {
		l.mode = signInOIDC
	}
	l.name, l.issuer, l.clientID, l.roleMap, l.caFile = c.OIDCProviderName, c.OIDCIssuer, c.OIDCClientID, c.OIDCRoleMap, c.OIDCCACertFile
	if l.roleMap == "" {
		l.roleMap = config.DefaultOIDCRoleMap
	}
	l.secret = ""
	l.problems, l.warnings, l.post = nil, nil, false
	l.stopCheck()
	if mode, ok := installedMode(l.s); ok {
		// An existing install shows only the mode it has.
		l.mode = mode
		if mode == signInOIDC {
			return l.toOIDC()
		}
		return l.toKeys()
	}
	if !l.s.scriptHasOIDC {
		l.mode = signInClerk
		return l.toKeys()
	}
	return l.toMode()
}

func (l *loginScreen) toMode() tea.Cmd {
	l.step = loginMode
	var cmd tea.Cmd
	l.form, cmd = l.s.newForm(huh.NewGroup(
		huh.NewSelect[string]().
			Title("How do people sign in to the console?").
			Description("Clerk is a hosted sign-in service. Your identity provider signs people in with their organization account (OpenID Connect).").
			Options(
				huh.NewOption("Clerk", signInClerk),
				huh.NewOption("Your identity provider (OIDC)", signInOIDC),
			).
			Value(&l.mode),
	))
	return cmd
}

func (l *loginScreen) toKeys() tea.Cmd {
	l.step = loginKeys
	var cmd tea.Cmd
	l.form, cmd = l.s.newForm(huh.NewGroup(
		huh.NewInput().
			Title("Clerk publishable key").
			Placeholder("pk_live_… or pk_test_…").
			Value(&l.pk).
			Validate(func(v string) error {
				if strings.TrimSpace(v) == "" {
					return errors.New("required")
				}
				if _, err := clerkkey.DecodePublishable(v); err != nil {
					return errors.New("not a valid publishable key (see below)")
				}
				return nil
			}),
		huh.NewInput().
			Title("Clerk secret key").
			Placeholder("sk_live_… or sk_test_…").
			EchoMode(huh.EchoModePassword).
			Value(&l.sk).
			Validate(func(string) error {
				l.attempted = true
				if hasError(l.findings()) {
					return errors.New("fix the problem shown below first")
				}
				return nil
			}),
		huh.NewInput().
			// No description: at 80x24 a blocking key error must stay visible below.
			Title("First admin email (optional: invited as admin)").
			Placeholder("you@example.com, or blank if the Clerk app has an admin").
			Value(&l.admin).
			Validate(func(v string) error {
				if strings.TrimSpace(v) == "" {
					return nil
				}
				return validEmail(v)
			}),
	))
	return tea.Batch(cmd, l.maybeProbe())
}

func (l *loginScreen) toDNS() tea.Cmd {
	l.step = loginDNS
	l.dnsAnswer = "yes"
	var cmd tea.Cmd
	l.form, cmd = l.s.newForm(huh.NewGroup(
		huh.NewSelect[string]().
			Title("Have you published the DNS records Clerk lists?").
			Options(
				huh.NewOption("Yes, they're published (Clerk shows them verified)", "yes"),
				huh.NewOption("Not yet: continue (sign-in fails until they are)", "later"),
			).
			Value(&l.dnsAnswer),
	))
	return cmd
}

// oidcRule is config.Validate's rule for one OIDC setting.
func oidcRule(key string) func(string) error {
	return func(v string) error {
		if m := config.OIDCFieldProblem(key, strings.TrimSpace(v)); m != "" {
			return errors.New(m)
		}
		return nil
	}
}

// keepsSecret reports whether an empty secret entry keeps a stored one.
func (l *loginScreen) keepsSecret() bool { return l.s.cfg.OIDCClientSecret != "" }

// oidcCAField is the Private CA file field's position in the OIDC form.
const oidcCAField = 5

// toOIDC opens the OIDC form; focusCA opens it on the Private CA file field.
func (l *loginScreen) toOIDC() tea.Cmd { return l.openOIDC(false) }

func (l *loginScreen) openOIDC(focusCA bool) tea.Cmd {
	l.step = loginOIDC
	secret := huh.NewInput().
		Title("Client secret").
		EchoMode(huh.EchoModePassword).
		Value(&l.secret).
		Validate(func(v string) error {
			if l.keepsSecret() && strings.TrimSpace(v) == "" {
				return nil
			}
			return oidcRule("OIDC_CLIENT_SECRET")(v)
		})
	if l.keepsSecret() {
		secret.Description("leave empty to keep the stored secret")
	}
	var cmd tea.Cmd
	l.form, cmd = l.s.newForm(huh.NewGroup(
		huh.NewInput().
			Title("Provider name (optional: the sign-in button's text)").
			Placeholder("your organization").
			Value(&l.name).
			Validate(oidcRule("OIDC_PROVIDER_NAME")),
		huh.NewInput().
			Title("Issuer URL").
			Placeholder("https://login.example.com/…").
			Value(&l.issuer).
			Validate(oidcRule("OIDC_ISSUER")),
		huh.NewInput().
			Title("Client ID").
			Value(&l.clientID).
			Validate(oidcRule("OIDC_CLIENT_ID")),
		secret,
		huh.NewInput().
			Title("Role map").
			Description("Achilles role = the value your provider sends").
			Value(&l.roleMap).
			Validate(oidcRule("OIDC_ROLE_MAP")),
		huh.NewInput().
			Title("Private CA file (optional)").
			Description(caFileDescription).
			Value(&l.caFile).
			Validate(oidcRule("OIDC_CA_CERT_FILE")),
	))
	if !focusCA {
		return cmd
	}
	// The problem names the CA file: open the form there. Every earlier
	// answer passed its check when the form was submitted.
	cmds := []tea.Cmd{cmd}
	for range oidcCAField {
		cmds = append(cmds, l.form.NextField())
	}
	return tea.Batch(cmds...)
}

func (l *loginScreen) toConfirm() tea.Cmd {
	l.step = loginOIDCConfirm
	l.proceed = "continue"
	label := "Continue"
	if l.unreachable {
		label = "Continue anyway"
	}
	var cmd tea.Cmd
	l.form, cmd = l.s.newForm(huh.NewGroup(
		huh.NewSelect[string]().
			Options(
				huh.NewOption(label, "continue"),
				huh.NewOption("Go back and change it", "back"),
			).
			Value(&l.proceed),
	))
	return cmd
}

// startCheck reads the discovery document off the UI thread.
func (l *loginScreen) startCheck() tea.Cmd {
	l.stopCheck()
	l.problems, l.warnings, l.unreachable, l.post, l.basicOnly, l.caCopy = nil, nil, false, false, false, false
	l.checkGen++
	l.step = loginOIDCCheck
	ctx, cancel := context.WithCancel(context.Background())
	l.cancel = cancel
	gen, url, ca, sys, root := l.checkGen, oidccheck.DiscoveryURL(l.issuer), l.caFile, l.s.deps.System, l.s.checkout()
	return func() tea.Msg {
		if sys == nil {
			return discoveryMsg{gen: gen, err: errors.New("this installer cannot read the provider's discovery document")}
		}
		// Where the deploy script reads it: from the repository root.
		path, usedCopy, err := sysprobe.ResolveCAFile(root, ca)
		if err != nil {
			return discoveryMsg{gen: gen, err: err}
		}
		f, err := sys.FetchJSON(ctx, url, path)
		return discoveryMsg{gen: gen, body: f.Body, err: err, usedCopy: usedCopy, storeUnknown: f.StoreUnknown}
	}
}

// stopCheck cancels a running discovery check; its answer, if one still
// comes, belongs to an older generation and is ignored.
func (l *loginScreen) stopCheck() {
	if l.cancel != nil {
		l.cancel()
		l.cancel = nil
	}
	l.checkGen++
}

// judge turns the discovery check's answer into the next step.
func (l *loginScreen) judge(m discoveryMsg) tea.Cmd {
	if l.cancel != nil {
		l.cancel()
		l.cancel = nil
	}
	l.caCopy = m.usedCopy
	switch err := m.err; {
	case err == nil:
		r := oidccheck.Check(l.issuer, m.body)
		if len(r.Problems) > 0 {
			l.problems = r.Problems
			return l.toOIDC()
		}
		l.warnings, l.post = r.Warnings, r.TokenAuthMethod == "post"
		if m.storeUnknown {
			l.warnings = append([]string{UnknownStoreMessage}, l.warnings...)
		}
		l.basicOnly = r.ListsBasic && !r.ListsPost
		if len(l.warnings) == 0 && !l.post && !l.caCopy && !l.clearsPost() {
			return done(l)
		}
		return l.toConfirm()
	case errors.Is(err, sysprobe.ErrHostOnlyTrust):
		// Trust the console does not have fails at sign-in.
		l.problems = []string{HostOnlyTrustMessage}
		return l.openOIDC(true)
	case errors.Is(err, sysprobe.ErrUntrustedCertificate):
		// A certificate this server does not trust fails at sign-in too.
		l.problems = []string{untrustedProvider}
		return l.openOIDC(true)
	case errors.Is(err, sysprobe.ErrCAFile):
		l.problems = []string{err.Error()}
		return l.openOIDC(true)
	case errors.As(err, new(*sysprobe.StatusError)):
		var se *sysprobe.StatusError
		errors.As(err, &se)
		l.problems = []string{oidccheck.NoDocument(oidccheck.DiscoveryURL(l.issuer), se.Status, se.Redirect)}
	case errors.Is(err, sysprobe.ErrBadAnswer), errors.Is(err, sysprobe.ErrURLNotAllowed):
		l.problems = []string{err.Error()}
	case errors.Is(err, sysprobe.ErrUnreachable):
		l.unreachable = true
		return l.toConfirm()
	default:
		l.problems = []string{err.Error()}
	}
	return l.toOIDC()
}

// findings is CheckFit for the current input. "Required" findings wait
// until the admin has tried to continue, so an empty form isn't all red.
func (l *loginScreen) findings() []clerkkey.Finding {
	all := clerkkey.CheckFit(l.pk, l.sk, l.s.class)
	if l.attempted {
		return all
	}
	var out []clerkkey.Finding
	for _, f := range all {
		if !strings.Contains(f.Message, "is required") {
			out = append(out, f)
		}
	}
	return out
}

func hasError(fs []clerkkey.Finding) bool {
	for _, f := range fs {
		if f.Severity == "error" {
			return true
		}
	}
	return false
}

// fapi is the decoded Frontend API host, or "".
func (l *loginScreen) fapi() (clerkkey.Key, bool) {
	k, err := clerkkey.DecodePublishable(l.pk)
	return k, err == nil
}

// maybeProbe starts a reachability check when the decoded host changed.
func (l *loginScreen) maybeProbe() tea.Cmd {
	k, ok := l.fapi()
	if !ok || k.FAPIHost == l.probeHost || l.s.deps.System == nil {
		return nil
	}
	l.probeHost, l.probing, l.probeErr = k.FAPIHost, true, nil
	host, sys := k.FAPIHost, l.s.deps.System
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), probeTimeout)
		defer cancel()
		return clerkProbeMsg{host: host, err: sys.HTTPReachable(ctx, "https://"+host+"/v1/environment")}
	}
}

func (l *loginScreen) Back() (bool, tea.Cmd) {
	switch l.step {
	case loginKeys, loginOIDC:
		if !l.choiceOffered() {
			return false, nil // no choice to go back to
		}
		l.problems = nil // they were about the form left
		return true, l.toMode()
	case loginDNS:
		return true, l.toKeys()
	case loginOIDCCheck:
		l.stopCheck()
		return true, l.toOIDC()
	case loginOIDCConfirm:
		return true, l.toOIDC()
	}
	return false, nil
}

func (l *loginScreen) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch m := msg.(type) {
	case clerkProbeMsg:
		if m.host == l.probeHost {
			l.probing, l.probeErr = false, m.err
		}
		return l, nil
	case discoveryMsg:
		if m.gen != l.checkGen || l.step != loginOIDCCheck {
			return l, nil // a check the admin went back from
		}
		return l, l.judge(m)
	}
	if l.step == loginOIDCCheck {
		return l, nil
	}
	completed, cmd := updateForm(l.form, msg)
	if l.step == loginKeys {
		cmd = tea.Batch(cmd, l.maybeProbe())
	}
	if !completed {
		return l, cmd
	}
	switch l.step {
	case loginMode:
		if l.mode == signInOIDC {
			return l, tea.Batch(cmd, l.toOIDC())
		}
		return l, tea.Batch(cmd, l.toKeys())
	case loginKeys:
		l.pk, l.sk, l.admin = strings.TrimSpace(l.pk), strings.TrimSpace(l.sk), strings.TrimSpace(l.admin)
		if k, ok := l.fapi(); ok && k.Live {
			return l, tea.Batch(cmd, l.toDNS())
		}
		return l, tea.Batch(cmd, done(l))
	case loginOIDC:
		for _, v := range []*string{&l.name, &l.issuer, &l.clientID, &l.secret, &l.roleMap, &l.caFile} {
			*v = strings.TrimSpace(*v)
		}
		return l, tea.Batch(cmd, l.startCheck())
	case loginOIDCConfirm:
		if l.proceed == "back" {
			return l, tea.Batch(cmd, l.toOIDC())
		}
		return l, tea.Batch(cmd, done(l))
	default:
		return l, tea.Batch(cmd, done(l))
	}
}

func (l *loginScreen) View() tea.View {
	t := l.s.theme
	w := l.s.width - 2
	var b strings.Builder
	switch l.step {
	case loginMode:
		return tea.NewView(l.form.View())
	case loginDNS:
		k, _ := l.fapi()
		b.WriteString(wrap(fmt.Sprintf("This production app's Frontend API is %s. Clerk's dashboard (Domains) lists DNS records (CNAMEs) for it to add to your public zone; sign-in fails until Clerk has verified them.", t.Strong.Render(k.FAPIHost)), l.s.width) + "\n\n")
		b.WriteString(l.probeLine() + "\n\n")
		b.WriteString(l.form.View())
		return tea.NewView(b.String())
	case loginOIDC, loginOIDCCheck, loginOIDCConfirm:
		return tea.NewView(l.oidcView())
	}
	// No switch hint here: a Clerk install's frames stay as they were, and at
	// 80x24 a blocking finding needs every line.
	if n := l.modeNote(); n != "" {
		b.WriteString(t.warn(wrap(n, w)) + "\n\n")
	}
	b.WriteString(t.Muted.Render(wrap(l.helpText(), l.s.width)) + "\n\n")
	b.WriteString(l.form.View() + "\n\n")
	if line := l.probeLine(); line != "" {
		b.WriteString(line + "\n")
	}
	for _, f := range l.findings() {
		if f.Severity == "error" {
			b.WriteString(t.bad(wrap(f.Message, w)) + "\n")
		} else {
			b.WriteString(t.warn(wrap(f.Message, w)) + "\n")
		}
	}
	return tea.NewView(strings.TrimRight(b.String(), "\n"))
}

// oidcView is the redirect URI to register, then the step's content.
func (l *loginScreen) oidcView() string {
	t := l.s.theme
	w := l.s.width - 2
	top := ""
	if n := l.modeNote(); n != "" && len(l.problems) == 0 {
		top = t.warn(wrap(n, w)) + "\n\n"
	}
	// The hint gives way to a problem or a warning: they must be read whole.
	if hint := l.switchHint(); hint != "" && len(l.problems) == 0 && l.step != loginOIDCConfirm {
		top += hint + "\n\n"
	}
	top += t.Muted.Render("Redirect URI to register at the provider:") + "\n"
	for _, part := range hardBreak(oidccheck.RedirectURI(l.s.cfg.AchillesDomain), l.s.width) {
		top += t.Code.Render(part) + "\n" // column 0, never cut or wrapped at a hyphen
	}
	switch l.step {
	case loginOIDCCheck:
		return top + "\n" + t.Muted.Render(wrap("Checking the provider's discovery document at "+oidccheck.DiscoveryURL(l.issuer)+"…", l.s.width))
	case loginOIDCConfirm:
		var b strings.Builder
		b.WriteString(top + "\n")
		if l.caCopy {
			b.WriteString(t.warn(wrapAll(CACopyNote(l.caFile), w)) + "\n")
		}
		if l.unreachable {
			b.WriteString(t.warn(wrapAll(unreachableProvider, w)) + "\n")
		}
		for _, m := range l.warnings {
			b.WriteString(t.warn(wrapAll(m, w)) + "\n")
		}
		if l.post {
			b.WriteString(t.ok(wrapAll(postOnlyProvider, w)) + "\n")
		}
		if l.clearsPost() {
			b.WriteString(t.ok(wrapAll(postCleared, w)) + "\n")
		}
		b.WriteString("\n" + l.form.View())
		return b.String()
	}
	var bottom strings.Builder
	for _, p := range l.problems {
		bottom.WriteString(t.bad(wrapAll(p, w)) + "\n")
	}
	under := strings.TrimRight(bottom.String(), "\n")
	// The form scrolls in what the redirect URI and the problems leave.
	avail := l.s.height - lipgloss.Height(top) - 1
	if under != "" {
		avail -= lipgloss.Height(under) + 1
	}
	l.form.WithHeight(max(avail, 3)) // the problem wins; the form still shows its focused field
	out := top + "\n" + l.form.View()
	if under != "" {
		out = strings.TrimRight(out, "\n ") + "\n\n" + under
	}
	return out
}

// helpText explains which Clerk keys fit this server name.
func (l *loginScreen) helpText() string {
	host := l.s.cfg.AchillesDomain
	if l.s.class.Kind == dnsclass.PublicDomain {
		return fmt.Sprintf("Create an app at dashboard.clerk.com and copy both keys from API Keys. For %s use production keys (pk_live_) from an app on that name or a parent domain. Development keys (pk_test_) are free and work too, but show a \"Development mode\" banner and have lower usage limits.", host)
	}
	return fmt.Sprintf("Create an app at dashboard.clerk.com and copy both keys from API Keys. %s is private-only, so use development keys (pk_test_): they are free but show a \"Development mode\" banner and have lower usage limits.", host)
}

// probeLine reports the Frontend API host and whether this server reaches it.
func (l *loginScreen) probeLine() string {
	t := l.s.theme
	k, ok := l.fapi()
	if !ok {
		return ""
	}
	head := "Frontend API: " + k.FAPIHost
	switch {
	case k.FAPIHost != l.probeHost || l.probing:
		return t.Muted.Render(head + " · checking reachability…")
	case l.probeErr != nil:
		return t.warn(wrap(head+" is not reachable from this server ("+l.probeErr.Error()+"). This only warns: browsers need to reach it, not the server.", l.s.width-2))
	default:
		return t.ok(head + " · reachable from this server")
	}
}

// Apply stores the chosen mode's answers. The other mode's settings go back
// to what the existing config held (blank without one): the wizard never
// writes answers of a mode the operator left, and never clears what the
// existing config held, on Reconfigure and Fresh alike (carryOIDC). A Clerk install over a file with no AUTH_MODE
// writes none (the file stays as it was before the choice existed).
func (l *loginScreen) Apply(c *config.Config) {
	var ex config.Config
	if l.s.existing != nil {
		ex = *l.s.existing
	}
	if l.mode == signInOIDC {
		c.AuthMode = "oidc"
		c.OIDCProviderName, c.OIDCIssuer, c.OIDCClientID = l.name, l.issuer, l.clientID
		if l.secret != "" {
			c.OIDCClientSecret = l.secret
		}
		c.OIDCRoleMap, c.OIDCCACertFile = l.roleMap, l.caFile
		c.OIDCTokenAuthMethod = l.tokenMethod()
		l.s.providerUnreachable = l.unreachable
		if mode, ok := installedMode(l.s); ok && mode == signInOIDC {
			carryOIDC(c, ex)
		}
		c.ClerkPublishableKey, c.ClerkSecretKey, c.AdminEmail = ex.ClerkPublishableKey, ex.ClerkSecretKey, ex.AdminEmail
		return
	}
	l.s.providerUnreachable = false
	c.AuthMode = ""
	if ex.AuthMode != "" {
		c.AuthMode = "clerk"
	}
	c.ClerkPublishableKey, c.ClerkSecretKey, c.AdminEmail = l.pk, l.sk, l.admin
	restoreOIDC(c, ex)
}

// storedMethod is the token method the existing config holds for this
// issuer: a stored method belongs to its issuer, and a "post" from another
// provider would break every sign-in at one that takes basic.
func (l *loginScreen) storedMethod() string {
	if l.s.existing != nil && l.issuer == l.s.existing.OIDCIssuer {
		return l.s.existing.OIDCTokenAuthMethod
	}
	return ""
}

// tokenMethod is OIDC_TOKEN_AUTH_METHOD after the last check: post for a
// post-only provider, never post for a basic-only one, else what is stored.
func (l *loginScreen) tokenMethod() string {
	switch m := l.storedMethod(); {
	case l.post:
		return "post"
	case l.basicOnly && m == "post":
		return ""
	default:
		return m
	}
}

// clearsPost: the last check removes a stored post (one line says so).
func (l *loginScreen) clearsPost() bool { return l.basicOnly && l.storedMethod() == "post" }

// carryOIDC puts back the OIDC settings no screen asks for, from an OIDC
// install's existing config: on Reconfigure they are there already, but Fresh
// starts from blank, and without OIDC_ORG_ID the backend refuses to start,
// without OIDC_ROLE_CLAIM nobody maps to a role. The token method has its own
// rule (Apply).
func carryOIDC(c *config.Config, ex config.Config) {
	c.OIDCScopes, c.OIDCRoleClaim, c.OIDCOrgID, c.OIDCLogout = ex.OIDCScopes, ex.OIDCRoleClaim, ex.OIDCOrgID, ex.OIDCLogout
	c.OIDCSessionIdleMinutes, c.OIDCSessionMaxHours, c.OIDCRevalidateMinutes = ex.OIDCSessionIdleMinutes, ex.OIDCSessionMaxHours, ex.OIDCRevalidateMinutes
}

// restoreOIDC puts every OIDC setting back to ex's.
func restoreOIDC(c *config.Config, ex config.Config) {
	c.OIDCIssuer, c.OIDCClientID, c.OIDCClientSecret = ex.OIDCIssuer, ex.OIDCClientID, ex.OIDCClientSecret
	c.OIDCProviderName, c.OIDCScopes, c.OIDCRoleClaim = ex.OIDCProviderName, ex.OIDCScopes, ex.OIDCRoleClaim
	c.OIDCRoleMap, c.OIDCOrgID = ex.OIDCRoleMap, ex.OIDCOrgID
	c.OIDCSessionIdleMinutes, c.OIDCSessionMaxHours, c.OIDCRevalidateMinutes = ex.OIDCSessionIdleMinutes, ex.OIDCSessionMaxHours, ex.OIDCRevalidateMinutes
	c.OIDCLogout, c.OIDCTokenAuthMethod, c.OIDCCACertFile = ex.OIDCLogout, ex.OIDCTokenAuthMethod, ex.OIDCCACertFile
}
