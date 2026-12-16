package signature

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"hash/crc32"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func tinyPNG(w, h int) []byte {
	// Minimal valid-enough PNG with IHDR, IDAT and IEND for storage tests.
	chunk := func(typ string, data []byte) []byte {
		out := make([]byte, 0, 12+len(data))
		var length [4]byte
		binary.BigEndian.PutUint32(length[:], uint32(len(data)))
		out = append(out, length[:]...)
		out = append(out, typ...)
		out = append(out, data...)
		crc := crc32.ChecksumIEEE(append([]byte(typ), data...))
		var sum [4]byte
		binary.BigEndian.PutUint32(sum[:], crc)
		out = append(out, sum[:]...)
		return out
	}
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], uint32(w))
	binary.BigEndian.PutUint32(ihdr[4:8], uint32(h))
	ihdr[8] = 8
	ihdr[9] = 6
	out := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	out = append(out, chunk("IHDR", ihdr)...)
	out = append(out, chunk("IDAT", []byte{0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01})...)
	out = append(out, chunk("IEND", nil)...)
	return out
}

func b64(data []byte) string {
	return base64.StdEncoding.EncodeToString(data)
}

func TestSaveListDeleteAndPersist(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "signatures")
	store, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(dir)
	if err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("dir mode = %v err=%v", info.Mode().Perm(), err)
	}
	sig, err := store.SavePNG(b64(tinyPNG(120, 60)))
	if err != nil {
		t.Fatal(err)
	}
	if sig.Width != 120 || sig.Height != 60 || sig.ID == "" || sig.CreatedAt == "" {
		t.Fatalf("signature = %+v", sig)
	}
	pngPath := filepath.Join(dir, sig.ID+".png")
	info, err = os.Stat(pngPath)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("png mode = %v err=%v", info.Mode().Perm(), err)
	}
	idxInfo, err := os.Stat(filepath.Join(dir, "index.json"))
	if err != nil || idxInfo.Mode().Perm() != 0o600 {
		t.Fatalf("index mode = %v err=%v", idxInfo.Mode().Perm(), err)
	}
	raw, err := store.ReadPNG(sig.ID)
	if err != nil || len(raw) == 0 {
		t.Fatalf("read failed: %v", err)
	}

	reloaded, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	list := reloaded.List()
	if len(list) != 1 || list[0].ID != sig.ID {
		t.Fatalf("reloaded list = %+v", list)
	}
	if err := reloaded.Delete(sig.ID); err != nil {
		t.Fatal(err)
	}
	if len(reloaded.List()) != 0 {
		t.Fatal("delete did not update list")
	}
	if _, err := os.Stat(pngPath); !os.IsNotExist(err) {
		t.Fatalf("png still exists: %v", err)
	}
	if err := reloaded.Delete(sig.ID); err == nil {
		t.Fatal("deleting missing signature should fail")
	}
}

func TestSaveValidatesInput(t *testing.T) {
	store, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string]string{
		"empty":      "",
		"bad base64": "!!!not-base64!!!",
		"not png":    b64([]byte("hello world, this is definitely not a png file")),
		"truncated":  b64([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}),
		"huge":       b64(make([]byte, maxBytes+10)),
	}
	for name, input := range cases {
		if _, err := store.SavePNG(input); err == nil {
			t.Errorf("%s: expected error", name)
		}
	}
	entries, _ := os.ReadDir(store.dir)
	if len(entries) != 0 {
		t.Fatalf("failed saves left files: %v", entries)
	}
	// data URL prefix is accepted.
	if _, err := store.SavePNG("data:image/png;base64," + b64(tinyPNG(20, 20))); err != nil {
		t.Fatalf("data URL rejected: %v", err)
	}
}

func TestCountLimit(t *testing.T) {
	store, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	png := b64(tinyPNG(10, 10))
	for i := 0; i < maxCount; i++ {
		if _, err := store.SavePNG(png); err != nil {
			t.Fatalf("save %d: %v", i, err)
		}
	}
	if _, err := store.SavePNG(png); err == nil {
		t.Fatal("expected count limit error")
	}
	if len(store.List()) != maxCount {
		t.Fatalf("list len = %d", len(store.List()))
	}
	if err := store.Delete(store.List()[0].ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.SavePNG(png); err != nil {
		t.Fatalf("save after delete failed: %v", err)
	}
}

func TestRejectsPathTraversal(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "sig")
	store, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	outer := filepath.Join(filepath.Dir(dir), "outside.png")
	if err := os.WriteFile(outer, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"../outside", "..\\outside", "", "../../etc/passwd", "ABCDEF"} {
		if err := store.Delete(id); err == nil {
			t.Errorf("Delete(%q) should fail", id)
		}
		if _, err := store.ReadPNG(id); err == nil {
			t.Errorf("ReadPNG(%q) should fail", id)
		}
	}
	if raw, err := os.ReadFile(outer); err != nil || string(raw) != "keep" {
		t.Fatalf("outside file modified: %q %v", raw, err)
	}
}

func TestToleratesCorruptIndexAndOrphans(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.json"), []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	orphanID := "0123456789abcdef0123456789abcdef"
	if err := os.WriteFile(filepath.Join(dir, orphanID+".png"), tinyPNG(5, 5), 0o600); err != nil {
		t.Fatal(err)
	}
	store, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := store.List(); len(got) != 0 {
		t.Fatalf("list = %+v, want empty", got)
	}
	if _, err := os.Stat(filepath.Join(dir, orphanID+".png")); err != nil {
		t.Fatalf("orphan png removed: %v", err)
	}
	// Saving repairs the index.
	if _, err := store.SavePNG(b64(tinyPNG(10, 10))); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "index.json"))
	if err != nil || !json.Valid(raw) {
		t.Fatalf("index not repaired: %q %v", raw, err)
	}
}

func TestConcurrentSaveDelete(t *testing.T) {
	store, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	png := b64(tinyPNG(10, 10))
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := store.SavePNG(png); err != nil {
				t.Errorf("save: %v", err)
			}
		}()
	}
	wg.Wait()
	if len(store.List()) != 10 {
		t.Fatalf("list len = %d", len(store.List()))
	}
	ids := store.List()
	for _, sig := range ids {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			if err := store.Delete(id); err != nil {
				t.Errorf("delete: %v", err)
			}
		}(sig.ID)
	}
	wg.Wait()
	if len(store.List()) != 0 {
		t.Fatalf("list after delete = %+v", store.List())
	}
}
