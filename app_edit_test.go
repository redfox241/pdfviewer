package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	wruntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"pdfviewer/internal/pdfstream"
	"pdfviewer/internal/printstage"
)

type editTestApp struct {
	app      *App
	dir      string
	docPath  string
	saveOpts *wruntime.SaveDialogOptions
	openOpts *wruntime.OpenDialogOptions
	nextSave string
	saveErr  error
	nextOpen string
	openErr  error
}

func newEditTestApp(t *testing.T) *editTestApp {
	t.Helper()
	dir := t.TempDir()
	docPath := filepath.Join(dir, "book.pdf")
	if err := os.WriteFile(docPath, []byte("%PDF-1.4 original"), 0o644); err != nil {
		t.Fatal(err)
	}
	store, err := printstage.New(filepath.Join(dir, "cache", "print"))
	if err != nil {
		t.Fatal(err)
	}
	app := &App{
		cfgDir:     dir,
		stream:     pdfstream.New(),
		prints:     store,
		printLimit: 1 << 20,
		docs: map[string]docEntry{
			"tok": {Path: docPath, Name: "book.pdf", Size: 16},
		},
	}
	harness := &editTestApp{app: app, dir: dir, docPath: docPath}
	app.saveDialog = func(_ context.Context, opts wruntime.SaveDialogOptions) (string, error) {
		copied := opts
		harness.saveOpts = &copied
		return harness.nextSave, harness.saveErr
	}
	app.openDialog = func(_ context.Context, opts wruntime.OpenDialogOptions) (string, error) {
		copied := opts
		harness.openOpts = &copied
		return harness.nextOpen, harness.openErr
	}
	return harness
}

func postEditStage(app *App, token string, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/edit/stage", bytes.NewReader(body))
	req.Header.Set("X-Doc-Token", token)
	rec := httptest.NewRecorder()
	app.serveHTTP(rec, req)
	return rec
}

func stageEdit(t *testing.T, app *App, body string) string {
	t.Helper()
	rec := postEditStage(app, "tok", []byte(body))
	if rec.Code != http.StatusOK {
		t.Fatalf("stage status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var payload struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil || payload.ID == "" {
		t.Fatalf("stage payload = %q err=%v", rec.Body.String(), err)
	}
	return payload.ID
}

func TestEditStageAndSave(t *testing.T) {
	h := newEditTestApp(t)
	id := stageEdit(t, h.app, "%PDF-1.7 edited")
	job, ok := h.app.prints.Get(id)
	if !ok || job.DocPath != h.docPath || job.IncludeAnnotations {
		t.Fatalf("job = %+v ok=%v", job, ok)
	}
	info, err := os.Stat(job.Path)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("staged mode = %v err=%v", info.Mode().Perm(), err)
	}

	target := filepath.Join(h.dir, "out")
	h.nextSave = target
	saved, err := h.app.SaveEditedPDF(id, "book-edited.pdf", "save", nil)
	if err != nil {
		t.Fatal(err)
	}
	if saved != target+".pdf" {
		t.Fatalf("saved = %q", saved)
	}
	raw, err := os.ReadFile(saved)
	if err != nil || string(raw) != "%PDF-1.7 edited" {
		t.Fatalf("content = %q err=%v", raw, err)
	}
	if h.saveOpts == nil {
		t.Fatal("save dialog not called")
	}
	if h.saveOpts.Title != "保存编辑副本" || h.saveOpts.DefaultFilename != "book-edited.pdf" || h.saveOpts.DefaultDirectory != filepath.Dir(h.docPath) {
		t.Fatalf("save opts = %+v", h.saveOpts)
	}
	if _, ok := h.app.prints.Get(id); ok {
		t.Fatal("staged job should be consumed")
	}
	if raw, _ := os.ReadFile(h.docPath); string(raw) != "%PDF-1.4 original" {
		t.Fatal("original document modified")
	}
}

func TestEditStageValidation(t *testing.T) {
	h := newEditTestApp(t)
	if rec := postEditStage(h.app, "missing", []byte("%PDF-1.4")); rec.Code != http.StatusForbidden {
		t.Fatalf("bad token status = %d", rec.Code)
	}
	req := httptest.NewRequest(http.MethodGet, "/edit/stage", nil)
	rec := httptest.NewRecorder()
	h.app.serveHTTP(rec, req)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET status = %d", rec.Code)
	}
	if rec := postEditStage(h.app, "tok", []byte("not a pdf")); rec.Code == http.StatusOK {
		t.Fatalf("non-PDF accepted: %d %s", rec.Code, rec.Body.String())
	}
	h.app.printLimit = 10
	if rec := postEditStage(h.app, "tok", bytes.Repeat([]byte("a"), 64)); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized status = %d", rec.Code)
	}
}

func TestSaveEditedPDFProtectsSources(t *testing.T) {
	h := newEditTestApp(t)
	id := stageEdit(t, h.app, "%PDF-1.7 edited")
	extPath := filepath.Join(h.dir, "external.pdf")
	if err := os.WriteFile(extPath, []byte("%PDF-1.4 external"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Direct original path.
	h.nextSave = h.docPath
	if _, err := h.app.SaveEditedPDF(id, "book-edited.pdf", "save", nil); err == nil || !strings.Contains(err.Error(), "原文件只读") {
		t.Fatalf("direct overwrite err = %v", err)
	}
	// Non-clean path resolving to the original.
	rel := filepath.Join(h.dir, ".", "sub", "..", "book.pdf")
	h.nextSave = rel
	if _, err := h.app.SaveEditedPDF(id, "book-edited.pdf", "save", nil); err == nil {
		t.Fatalf("relative overwrite not blocked")
	}
	if raw, _ := os.ReadFile(h.docPath); string(raw) != "%PDF-1.4 original" {
		t.Fatal("original modified after rejected save")
	}

	// Symlink pointing at the original file.
	link := filepath.Join(h.dir, "link.pdf")
	if err := os.Symlink(h.docPath, link); err == nil {
		h.nextSave = link
		if _, err := h.app.SaveEditedPDF(id, "book-edited.pdf", "save", nil); err == nil {
			t.Fatal("symlink overwrite not blocked")
		}
	}

	// Protected external source path.
	h.nextSave = extPath
	if _, err := h.app.SaveEditedPDF(id, "book-edited.pdf", "save", []string{extPath}); err == nil || !strings.Contains(err.Error(), "原文件只读") {
		t.Fatalf("external overwrite err = %v", err)
	}

	// A different path is allowed.
	target := filepath.Join(h.dir, "copy.pdf")
	h.nextSave = target
	saved, err := h.app.SaveEditedPDF(id, "book-edited.pdf", "save", []string{extPath})
	if err != nil || saved != target {
		t.Fatalf("allowed save = %q err=%v", saved, err)
	}
}

func TestSaveEditedPDFCancelAndErrors(t *testing.T) {
	h := newEditTestApp(t)
	id := stageEdit(t, h.app, "%PDF-1.7 edited")
	h.nextSave = ""
	saved, err := h.app.SaveEditedPDF(id, "book-edited.pdf", "save", nil)
	if err != nil || saved != "" {
		t.Fatalf("cancel = %q err=%v", saved, err)
	}
	if _, ok := h.app.prints.Get(id); !ok {
		t.Fatal("cancelled save removed staged job")
	}
	h.app.prints.Discard(id)

	id = stageEdit(t, h.app, "%PDF-1.7 edited")
	h.nextSave = filepath.Join(h.dir, "no-such-dir", "target.pdf")
	// Create a regular file where the directory should be so SaveTo fails.
	blocker := filepath.Join(h.dir, "blocked")
	if err := os.WriteFile(blocker, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	h.nextSave = filepath.Join(blocker, "target.pdf")
	if _, err := h.app.SaveEditedPDF(id, "book-edited.pdf", "save", nil); err == nil {
		t.Fatal("expected write error")
	}
	if _, ok := h.app.prints.Get(id); !ok {
		t.Fatal("failed save should keep staged job")
	}
	h.app.prints.Discard(id)

	h.nextSave = filepath.Join(h.dir, "x.pdf")
	h.saveErr = os.ErrPermission
	if _, err := h.app.SaveEditedPDF(id, "book-edited.pdf", "save", nil); err == nil {
		t.Fatal("expected dialog error")
	}
	// Invalid id.
	if _, err := h.app.SaveEditedPDF("missing", "x.pdf", "save", nil); err == nil {
		t.Fatal("expected missing job error")
	}
}

func TestSaveEditedPDFExtractDefaultsAndCaseFold(t *testing.T) {
	h := newEditTestApp(t)
	id := stageEdit(t, h.app, "%PDF-1.7 edited")
	h.nextSave = filepath.Join(h.dir, "extracted.pdf")
	if _, err := h.app.SaveEditedPDF(id, "", "extract", nil); err != nil {
		t.Fatal(err)
	}
	if h.saveOpts == nil || h.saveOpts.Title != "提取所选页面" || h.saveOpts.DefaultFilename != "book-提取.pdf" {
		t.Fatalf("extract opts = %+v", h.saveOpts)
	}
	if got := editedDefaultName("report.PDF", true); got != "report-提取.pdf" {
		t.Fatalf("editedDefaultName = %q", got)
	}
	if !pathsEqual(filepath.Join(h.dir, "Book.PDF"), filepath.Join(h.dir, "book.pdf")) {
		t.Fatal("case-fold path comparison failed")
	}
}

func TestPickPDFSourceTransient(t *testing.T) {
	h := newEditTestApp(t)
	second := filepath.Join(h.dir, "second.pdf")
	if err := os.WriteFile(second, []byte("%PDF-1.4 second"), 0o644); err != nil {
		t.Fatal(err)
	}
	h.nextOpen = second
	info, err := h.app.PickPDFSource()
	if err != nil || info == nil {
		t.Fatalf("PickPDFSource = %v err=%v", info, err)
	}
	if info.Path != second || info.Name != "second.pdf" || info.URL != "/pdf/"+info.Token {
		t.Fatalf("info = %+v", info)
	}
	if h.openOpts == nil || h.openOpts.Title == "" {
		t.Fatal("open dialog options missing")
	}
	entry, ok := h.app.docs[info.Token]
	if !ok || !entry.Transient || entry.DocID != 0 {
		t.Fatalf("doc entry = %+v ok=%v", entry, ok)
	}
	rec := httptest.NewRecorder()
	h.app.serveHTTP(rec, httptest.NewRequest(http.MethodGet, info.URL, nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "%PDF-1.4 second" {
		t.Fatalf("stream status=%d body=%q", rec.Code, rec.Body.String())
	}

	// Multiple transient tokens coexist; closing one leaves the other alive.
	third := filepath.Join(h.dir, "third.pdf")
	if err := os.WriteFile(third, []byte("%PDF-1.4 third"), 0o644); err != nil {
		t.Fatal(err)
	}
	h.nextOpen = third
	info2, err := h.app.PickPDFSource()
	if err != nil || info2 == nil || info2.Token == info.Token {
		t.Fatalf("second source = %+v err=%v", info2, err)
	}
	h.app.CloseDocument(info.Token)
	if _, err := h.app.doc(info.Token); err == nil {
		t.Fatal("closed transient token still valid")
	}
	if _, err := h.app.doc(info2.Token); err != nil {
		t.Fatalf("other transient token invalid: %v", err)
	}
	h.app.CloseDocument(info.Token) // idempotent

	// Cancel.
	h.nextOpen = ""
	got, err := h.app.PickPDFSource()
	if err != nil || got != nil {
		t.Fatalf("cancel = %v err=%v", got, err)
	}
	// Wrong extension and directory.
	notPDF := filepath.Join(h.dir, "note.txt")
	_ = os.WriteFile(notPDF, []byte("x"), 0o644)
	h.nextOpen = notPDF
	if _, err := h.app.PickPDFSource(); err == nil {
		t.Fatal("non-PDF accepted")
	}
	h.nextOpen = h.dir
	dirPDF := filepath.Join(h.dir, "folder.pdf")
	_ = os.Mkdir(dirPDF, 0o755)
	h.nextOpen = dirPDF
	if _, err := h.app.PickPDFSource(); err == nil {
		t.Fatal("directory accepted")
	}
}

func TestPickImage(t *testing.T) {
	h := newEditTestApp(t)
	png := []byte{0x89, 'P', 'N', 'G', 1, 2, 3}
	path := filepath.Join(h.dir, "sig.png")
	if err := os.WriteFile(path, png, 0o644); err != nil {
		t.Fatal(err)
	}
	h.nextOpen = path
	got, err := h.app.PickImage()
	if err != nil {
		t.Fatal(err)
	}
	want := "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
	if got != want {
		t.Fatalf("data url = %q", got)
	}

	h.nextOpen = ""
	if got, err := h.app.PickImage(); err != nil || got != "" {
		t.Fatalf("cancel = %q err=%v", got, err)
	}

	bad := filepath.Join(h.dir, "x.svg")
	_ = os.WriteFile(bad, []byte("<svg/>"), 0o644)
	h.nextOpen = bad
	if _, err := h.app.PickImage(); err == nil {
		t.Fatal("unsupported image accepted")
	}

	large := filepath.Join(h.dir, "large.png")
	f, err := os.Create(large)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(20<<20 + 1); err != nil {
		t.Fatal(err)
	}
	f.Close()
	h.nextOpen = large
	if _, err := h.app.PickImage(); err == nil || !strings.Contains(err.Error(), "过大") {
		t.Fatalf("oversized image err = %v", err)
	}

	if runtime.GOOS != "windows" {
		special := filepath.Join(h.dir, "special.png")
		if err := os.Symlink("/dev/null", special); err == nil {
			h.nextOpen = special
			if _, err := h.app.PickImage(); err == nil || !strings.Contains(err.Error(), "普通文件") {
				t.Fatalf("non-regular image err = %v", err)
			}
		}
	}
}

func TestSignatureBindings(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	app := NewApp()
	t.Cleanup(func() {
		if app.notes != nil {
			_ = app.notes.Close()
		}
	})
	if app.signatures == nil {
		t.Fatalf("signature store unavailable: %s", app.signatureErr)
	}
	if list := app.ListSignatures(); len(list) != 0 {
		t.Fatalf("initial list = %+v", list)
	}
	// tiny valid PNG from the store test shape.
	png := makeMinimalPNG()
	sig, err := app.SaveSignature(base64.StdEncoding.EncodeToString(png))
	if err != nil {
		t.Fatal(err)
	}
	list := app.ListSignatures()
	if len(list) != 1 || list[0].ID != sig.ID {
		t.Fatalf("list = %+v", list)
	}
	url, err := app.ReadSignature(sig.ID)
	if err != nil || !strings.HasPrefix(url, "data:image/png;base64,") {
		t.Fatalf("ReadSignature = %q err=%v", url, err)
	}
	if err := app.DeleteSignature(sig.ID); err != nil {
		t.Fatal(err)
	}
	if len(app.ListSignatures()) != 0 {
		t.Fatal("signature not deleted")
	}
	if _, err := app.SaveSignature("not-base64"); err == nil {
		t.Fatal("invalid signature accepted")
	}
}

func makeMinimalPNG() []byte {
	// 1x1 transparent RGBA PNG used by signature binding tests.
	raw, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
	if err != nil {
		panic(err)
	}
	return raw
}
