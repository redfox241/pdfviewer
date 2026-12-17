// Package signature stores reusable handwritten signatures as PNG files in the
// user's private config directory.
package signature

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"image/png"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	maxBytes    = 2 << 20
	maxCount    = 50
	maxPixelDim = 4096
	maxPixels   = 4 << 20
	indexName   = "index.json"
)

var validID = regexp.MustCompile(`^[a-f0-9]{32}$`)

// Signature describes one stored signature image.
type Signature struct {
	ID        string `json:"id"`
	CreatedAt string `json:"createdAt"`
	Width     int    `json:"width"`
	Height    int    `json:"height"`
}

// Store manages the signature library on disk.
type Store struct {
	mu        sync.Mutex
	dir       string
	indexPath string
	entries   []Signature
}

// New opens (or creates) a signature store under dir.
func New(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	_ = os.Chmod(dir, 0o700)
	s := &Store{dir: dir, indexPath: filepath.Join(dir, indexName)}
	s.load()
	return s, nil
}

func (s *Store) load() {
	s.entries = nil
	raw, err := os.ReadFile(s.indexPath)
	if err != nil {
		return
	}
	var list []Signature
	if err := json.Unmarshal(raw, &list); err != nil {
		return
	}
	for _, entry := range list {
		if !validID.MatchString(entry.ID) {
			continue
		}
		if _, err := os.Stat(filepath.Join(s.dir, entry.ID+".png")); err != nil {
			continue
		}
		s.entries = append(s.entries, entry)
	}
}

func (s *Store) persist() error {
	raw, err := json.MarshalIndent(s.entries, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.dir, ".index-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		tmp.Close()
		os.Remove(tmpName)
	}
	if _, err := tmp.Write(raw); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, s.indexPath); err != nil {
		// Windows refuses to replace an existing file with Rename.
		if removeErr := os.Remove(s.indexPath); removeErr == nil {
			err = os.Rename(tmpName, s.indexPath)
		}
		if err != nil {
			os.Remove(tmpName)
			return err
		}
	}
	return nil
}

// List returns a copy of the signature metadata list.
func (s *Store) List() []Signature {
	if s == nil {
		return []Signature{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Signature, len(s.entries))
	copy(out, s.entries)
	return out
}

func validatePNGChunks(raw []byte) error {
	if len(raw) < 8 {
		return fmt.Errorf("签名图片不是有效的 PNG")
	}
	off := 8
	first := true
	seenIDAT := false
	seenIEND := false
	for off < len(raw) {
		if len(raw)-off < 12 {
			return fmt.Errorf("签名图片不是有效的 PNG")
		}
		length := binary.BigEndian.Uint32(raw[off : off+4])
		if uint64(length) > uint64(len(raw)-off-12) {
			return fmt.Errorf("签名图片不是有效的 PNG")
		}
		typ := string(raw[off+4 : off+8])
		dataEnd := off + 8 + int(length)
		wantCRC := binary.BigEndian.Uint32(raw[dataEnd : dataEnd+4])
		gotCRC := crc32.ChecksumIEEE(raw[off+4 : dataEnd])
		if wantCRC != gotCRC {
			return fmt.Errorf("签名图片不是有效的 PNG")
		}
		if first {
			if typ != "IHDR" || length != 13 {
				return fmt.Errorf("签名图片缺少 IHDR 头")
			}
			first = false
		} else if typ == "IHDR" {
			return fmt.Errorf("签名图片不是有效的 PNG")
		}
		if typ == "IDAT" {
			seenIDAT = true
		}
		if typ == "IEND" {
			if length != 0 {
				return fmt.Errorf("签名图片不是有效的 PNG")
			}
			seenIEND = true
			off = dataEnd + 4
			break
		}
		off = dataEnd + 4
	}
	if !seenIDAT || !seenIEND || off != len(raw) {
		return fmt.Errorf("签名图片不是有效的 PNG")
	}
	return nil
}

func decodePNG(dataURL string) ([]byte, int, int, error) {
	s := strings.TrimSpace(dataURL)
	if strings.HasPrefix(strings.ToLower(s), "data:") {
		if idx := strings.Index(s, ","); idx >= 0 {
			s = s[idx+1:]
		}
	}
	if s == "" {
		return nil, 0, 0, fmt.Errorf("签名内容为空")
	}
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return nil, 0, 0, fmt.Errorf("签名图片编码无效")
	}
	if len(raw) > maxBytes {
		return nil, 0, 0, fmt.Errorf("签名图片过大（上限 %d MB）", maxBytes>>20)
	}
	if len(raw) < 24 {
		return nil, 0, 0, fmt.Errorf("签名图片不是有效的 PNG")
	}
	if err := validatePNGChunks(raw); err != nil {
		return nil, 0, 0, err
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return nil, 0, 0, fmt.Errorf("签名图片不是有效的 PNG")
	}
	w, h := cfg.Width, cfg.Height
	if w <= 0 || h <= 0 || w > maxPixelDim || h > maxPixelDim || w > maxPixels/h {
		return nil, 0, 0, fmt.Errorf("签名图片尺寸无效")
	}
	if _, err := png.Decode(bytes.NewReader(raw)); err != nil {
		return nil, 0, 0, fmt.Errorf("签名图片不是有效的 PNG")
	}
	return raw, w, h, nil
}

// SavePNG validates and stores a base64 PNG signature.
func (s *Store) SavePNG(pngBase64 string) (Signature, error) {
	if s == nil {
		return Signature{}, fmt.Errorf("签名库不可用")
	}
	raw, w, h, err := decodePNG(pngBase64)
	if err != nil {
		return Signature{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.entries) >= maxCount {
		return Signature{}, fmt.Errorf("签名数量已达上限（%d 个），请先删除旧签名", maxCount)
	}
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return Signature{}, err
	}
	id := hex.EncodeToString(buf)
	path := filepath.Join(s.dir, id+".png")
	tmp, err := os.CreateTemp(s.dir, ".sig-*")
	if err != nil {
		return Signature{}, err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		tmp.Close()
		os.Remove(tmpName)
	}
	if _, err := tmp.Write(raw); err != nil {
		cleanup()
		return Signature{}, err
	}
	if err := tmp.Chmod(0o600); err != nil {
		cleanup()
		return Signature{}, err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return Signature{}, err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return Signature{}, err
	}
	if err := os.Rename(tmpName, path); err != nil {
		os.Remove(tmpName)
		return Signature{}, err
	}
	entry := Signature{
		ID:        id,
		CreatedAt: time.Now().UTC().Format(time.RFC3339Nano),
		Width:     w,
		Height:    h,
	}
	prev := append([]Signature(nil), s.entries...)
	s.entries = append(s.entries, entry)
	if err := s.persist(); err != nil {
		s.entries = prev
		_ = os.Remove(path)
		return Signature{}, err
	}
	return entry, nil
}

// ReadPNG returns the raw PNG bytes for a stored signature.
func (s *Store) ReadPNG(id string) ([]byte, error) {
	if s == nil {
		return nil, fmt.Errorf("签名库不可用")
	}
	if !validID.MatchString(id) {
		return nil, fmt.Errorf("签名不存在")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, entry := range s.entries {
		if entry.ID == id {
			return os.ReadFile(filepath.Join(s.dir, id+".png"))
		}
	}
	return nil, fmt.Errorf("签名不存在")
}

// Delete removes a signature from the library.
func (s *Store) Delete(id string) error {
	if s == nil {
		return fmt.Errorf("签名库不可用")
	}
	if !validID.MatchString(id) {
		return fmt.Errorf("签名不存在")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i, entry := range s.entries {
		if entry.ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return fmt.Errorf("签名不存在")
	}
	prev := append([]Signature(nil), s.entries...)
	s.entries = append(s.entries[:idx], s.entries[idx+1:]...)
	if err := s.persist(); err != nil {
		s.entries = prev
		return err
	}
	if err := os.Remove(filepath.Join(s.dir, id+".png")); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
