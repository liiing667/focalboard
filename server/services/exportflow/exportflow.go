// Copyright (c) 2021-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Package exportflow implements the rollbackable identity shared by board-tree
// copying, download filename allocation and manifest commitment.
package exportflow

import (
	"archive/zip"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	// ArchiveExtension is the Focalboard board archive suffix.
	ArchiveExtension = ".boardarchive"
	// ManifestSuffix is appended to a package name for its sidecar manifest.
	ManifestSuffix       = ".manifest.json"
	archiveFormatVersion = 2
	listFileName         = "download-list.json"
)

var (
	forbiddenFileNameRE  = regexp.MustCompile(`[\\/\x00-\x1f\x7f?*:<>|"]+`)
	whitespaceRE         = regexp.MustCompile(`\s+`)
	repeatedDashRE       = regexp.MustCompile(`-{2,}`)
	reservedWindowsNames = map[string]bool{
		"CON": true, "PRN": true, "AUX": true, "NUL": true,
		"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true,
		"COM6": true, "COM7": true, "COM8": true, "COM9": true,
		"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true,
		"LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
	}
)

// BoardRef is the stable board identity carried through a copy/export flow.
type BoardRef struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	TeamID     string `json:"teamId,omitempty"`
	IsTemplate bool   `json:"isTemplate,omitempty"`
}

// TreeNode is the minimal board-tree record needed to verify a copied tree.
type TreeNode struct {
	ID       string `json:"id"`
	ParentID string `json:"parentId,omitempty"`
	RootID   string `json:"rootId,omitempty"`
	Type     string `json:"type"`
	Title    string `json:"title,omitempty"`
}

// BoardTree contains the source and rollbackable copied board plus its nodes.
type BoardTree struct {
	Source BoardRef   `json:"source"`
	Copy   BoardRef   `json:"copy"`
	Nodes  []TreeNode `json:"nodes"`
}

// EntryHash records the checksum of one archive entry.
type EntryHash struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// Manifest is the shared identity and commitment record for one export.
type Manifest struct {
	SchemaVersion int         `json:"schemaVersion"`
	ExportID      string      `json:"exportId"`
	RollbackToken string      `json:"rollbackToken"`
	CopyID        string      `json:"copyId"`
	SourceBoardID string      `json:"sourceBoardId"`
	Title         string      `json:"title"`
	Slug          string      `json:"slug"`
	Round         int         `json:"round"`
	FileName      string      `json:"fileName"`
	ManifestName  string      `json:"manifestName"`
	CreatedAt     time.Time   `json:"createdAt"`
	Status        string      `json:"status"`
	Tree          BoardTree   `json:"tree"`
	Entries       []EntryHash `json:"entries,omitempty"`
	PackageSize   int64       `json:"packageSize,omitempty"`
	PackageSHA256 string      `json:"packageSha256,omitempty"`
}

// DownloadRecord is the committed download-list entry and manifest snapshot.
type DownloadRecord struct {
	Manifest
	CommittedAt time.Time `json:"committedAt"`
}

// DownloadList is the atomic download list presented to operators/checkers.
type DownloadList struct {
	Version   int              `json:"version"`
	Downloads []DownloadRecord `json:"downloads"`
}

// RollbackRecord explains a compensated or failed flow operation.
type RollbackRecord struct {
	SchemaVersion int       `json:"schemaVersion"`
	ExportID      string    `json:"exportId"`
	CopyID        string    `json:"copyId"`
	FileName      string    `json:"fileName"`
	ManifestName  string    `json:"manifestName"`
	Reason        string    `json:"reason"`
	Status        string    `json:"status"`
	RolledBackAt  time.Time `json:"rolledBackAt"`
}

// Request starts one rollbackable copy-export round.
type Request struct {
	Title         string
	SourceBoardID string
	CopyID        string
	TeamID        string
	Round         int
	ExportID      string
	RollbackToken string
	CreatedAt     time.Time
	Now           func() time.Time
	Tree          BoardTree
	// PackageWriter allows tests and callers to replace the archive writer.
	PackageWriter func(io.Writer, Manifest) error
}

// Result is the committed outcome of Run.
type Result struct {
	Manifest     Manifest
	Record       DownloadRecord
	PackagePath  string
	ManifestPath string
}

// Registry stores staging, published packages, manifests and the download list.
type Registry struct {
	root string
	mu   sync.Mutex
}

// NewRegistry creates the on-disk flow registry.
func NewRegistry(root string) (*Registry, error) {
	if strings.TrimSpace(root) == "" {
		return nil, fmt.Errorf("exportflow: registry root is required")
	}
	r := &Registry{root: root}
	for _, dir := range []string{"downloads", "manifests", "staging", "operations", "rollbacks"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0o755); err != nil {
			return nil, fmt.Errorf("exportflow: create %s: %w", dir, err)
		}
	}
	return r, nil
}

// Root returns the registry root.
func (r *Registry) Root() string { return r.root }

// NewExportID returns a unique export operation identifier.
func NewExportID() string { return "exp-" + randomHex(8) }

// NewRollbackToken returns a random compensation token.
func NewRollbackToken() string { return randomHex(16) }

func randomHex(byteCount int) string {
	b := make([]byte, byteCount)
	if _, err := rand.Read(b); err != nil {
		panic(fmt.Sprintf("exportflow: cannot read random bytes: %v", err))
	}
	return hex.EncodeToString(b)
}

// SanitizeFileName removes every path separator, query fragment and reserved
// character rather than only the first occurrence. Unicode/CJK titles remain.
func SanitizeFileName(value string) string {
	value = strings.ToValidUTF8(value, "?")
	value = forbiddenFileNameRE.ReplaceAllString(value, "")
	value = strings.Map(func(r rune) rune {
		if r == 0x7f || (r >= 0x00 && r <= 0x1f) {
			return -1
		}
		return r
	}, value)
	value = whitespaceRE.ReplaceAllString(value, " ")
	value = strings.TrimSpace(value)
	value = strings.Trim(value, ".")
	if value == "" {
		return "Untitled"
	}
	stem := value
	if dot := strings.IndexByte(value, '.'); dot >= 0 {
		stem = value[:dot]
	}
	if reservedWindowsNames[strings.ToUpper(stem)] {
		value += "_"
	}
	runes := []rune(value)
	if len(runes) > 120 {
		value = strings.TrimRight(string(runes[:120]), ". ")
	}
	if value == "" {
		return "Untitled"
	}
	return value
}

// SlugifyTitle turns an operator-visible title into a safe filename stem while
// preserving ordinary Chinese and other Unicode characters.
func SlugifyTitle(title string) string {
	if strings.TrimSpace(title) == "" {
		return "activity-board"
	}
	replacer := strings.NewReplacer(
		`\`, "-", "/", "-", "?", "-", "*", "-", ":", "-",
		"<", "-", ">", "-", "|", "-", `"`, "-",
		"\t", "-", "\n", "-", "\r", "-",
	)
	slug := replacer.Replace(title)
	slug = whitespaceRE.ReplaceAllString(slug, "-")
	slug = repeatedDashRE.ReplaceAllString(slug, "-")
	slug = strings.Trim(slug, "-_. ")
	return SanitizeFileName(slug)
}

// SafeIdentityPart makes a board/copy ID safe to use as one filename segment.
func SafeIdentityPart(value string) string {
	var builder strings.Builder
	for _, r := range strings.TrimSpace(value) {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9'),
			r == '-', r == '_', r >= 0x80:
			builder.WriteRune(r)
		default:
			builder.WriteByte('_')
		}
	}
	out := builder.String()
	if runes := []rune(out); len(runes) > 48 {
		out = string(runes[:48])
	}
	out = strings.Trim(out, "_-.")
	if out == "" {
		return "copy"
	}
	return out
}

// ArchiveFileName allocates the stable unique package name for a copy identity
// and export round. Round zero omits the round suffix for identity-only use.
func ArchiveFileName(title, copyID string, round int) string {
	slug := SlugifyTitle(title)
	copyPart := SafeIdentityPart(copyID)
	if round <= 0 {
		return fmt.Sprintf("%s__copy-%s%s", slug, copyPart, ArchiveExtension)
	}
	return fmt.Sprintf("%s__copy-%s__round-%04d%s", slug, copyPart, round, ArchiveExtension)
}

// ManifestFileName returns the sidecar manifest name for a package file name.
func ManifestFileName(packageFileName string) string {
	return packageFileName + ManifestSuffix
}

// ContentDisposition builds a safe RFC 6266 header with UTF-8 fallback.
func ContentDisposition(fileName string) string {
	asciiFallback := strings.Map(func(r rune) rune {
		if r < 0x80 {
			return r
		}
		return '_'
	}, fileName)
	asciiFallback = strings.ReplaceAll(asciiFallback, `"`, "_")
	return fmt.Sprintf(
		`attachment; filename="%s"; filename*=UTF-8''%s`,
		asciiFallback,
		url.PathEscape(fileName),
	)
}

// CopyBoardTree performs the tree-identity rewrite used by the rollbackable
// copy step. The real SQL store owns the database transaction; this function
// gives export naming and manifests the same copied-tree identity.
func CopyBoardTree(source BoardRef, nodes []TreeNode, newCopyID string, newNodeID func(oldID string) string) (BoardTree, map[string]string) {
	mapping := make(map[string]string, len(nodes)+1)
	mapping[source.ID] = newCopyID
	for _, node := range nodes {
		if node.ID == source.ID {
			mapping[node.ID] = newCopyID
			continue
		}
		newID := ""
		if newNodeID != nil {
			newID = newNodeID(node.ID)
		}
		if strings.TrimSpace(newID) == "" {
			newID = "node-" + randomHex(6)
		}
		mapping[node.ID] = SafeIdentityPart(newID)
	}

	copiedNodes := make([]TreeNode, 0, len(nodes))
	for _, node := range nodes {
		copied := node
		copied.ID = mapping[node.ID]
		if node.ParentID != "" {
			if mapped, ok := mapping[node.ParentID]; ok {
				copied.ParentID = mapped
			}
		}
		if node.RootID != "" {
			if mapped, ok := mapping[node.RootID]; ok {
				copied.RootID = mapped
			}
		}
		copiedNodes = append(copiedNodes, copied)
	}

	copyRef := source
	copyRef.ID = newCopyID
	copyRef.Title = source.Title // Duplicate intentionally preserves the title.
	return BoardTree{Source: source, Copy: copyRef, Nodes: copiedNodes}, mapping
}

// ListDownloads returns the committed download list.
func (r *Registry) ListDownloads() (*DownloadList, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.loadListLocked()
}

// GetManifest reads a committed sidecar manifest by package file name.
func (r *Registry) GetManifest(packageFileName string) (*Manifest, error) {
	manifestPath := filepath.Join(r.root, "manifests", ManifestFileName(packageFileName))
	b, err := os.ReadFile(manifestPath)
	if err != nil {
		return nil, fmt.Errorf("exportflow: read manifest %s: %w", manifestPath, err)
	}
	var manifest Manifest
	if err := json.Unmarshal(b, &manifest); err != nil {
		return nil, fmt.Errorf("exportflow: decode manifest %s: %w", manifestPath, err)
	}
	return &manifest, nil
}

// Run executes one complete begin-allocate-build-commit-or-rollback flow.
func (r *Registry) Run(req Request) (*Result, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	now := time.Now
	if req.Now != nil {
		now = req.Now
	}
	createdAt := now().UTC()
	exportID := strings.TrimSpace(req.ExportID)
	if exportID == "" {
		exportID = NewExportID()
	}
	rollbackToken := strings.TrimSpace(req.RollbackToken)
	if rollbackToken == "" {
		rollbackToken = NewRollbackToken()
	}
	copyID := strings.TrimSpace(req.CopyID)
	if copyID == "" {
		copyID = exportID
	}

	list, err := r.loadListLocked()
	if err != nil {
		return nil, err
	}
	occupied := make(map[string]bool)
	for _, record := range list.Downloads {
		occupied[record.FileName] = true
	}
	if entries, readErr := os.ReadDir(filepath.Join(r.root, "downloads")); readErr == nil {
		for _, entry := range entries {
			if !entry.IsDir() {
				occupied[entry.Name()] = true
			}
		}
	}

	round := req.Round
	if round <= 0 {
		round = 1
		for _, record := range list.Downloads {
			if record.CopyID == copyID && record.Round >= round {
				round = record.Round + 1
			}
		}
	}
	desiredName := ArchiveFileName(req.Title, copyID, round)
	fileName := uniqueFileName(desiredName, occupied, exportID)
	manifestName := ManifestFileName(fileName)

	manifest := Manifest{
		SchemaVersion: 1,
		ExportID:      exportID,
		RollbackToken: rollbackToken,
		CopyID:        copyID,
		SourceBoardID: req.SourceBoardID,
		Title:         req.Title,
		Slug:          SlugifyTitle(req.Title),
		Round:         round,
		FileName:      fileName,
		ManifestName:  manifestName,
		CreatedAt:     createdAt,
		Status:        "committed",
		Tree:          req.Tree,
	}

	stagingDir := filepath.Join(r.root, "staging", exportID)
	if err := os.MkdirAll(stagingDir, 0o755); err != nil {
		return nil, fmt.Errorf("exportflow: create staging: %w", err)
	}
	if err := writeJSONAtomic(filepath.Join(stagingDir, "pending.json"), manifest); err != nil {
		_ = os.RemoveAll(stagingDir)
		return nil, err
	}

	packageTmp := filepath.Join(stagingDir, "package.boardarchive.tmp")
	packageFile, err := os.OpenFile(packageTmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		_, _ = r.rollbackLocked(manifest, "cannot create staging package: "+err.Error())
		return nil, err
	}
	hasher := sha256.New()
	packageWriter := req.PackageWriter
	if packageWriter == nil {
		packageWriter = func(w io.Writer, m Manifest) error {
			return WriteBoardArchive(w, req.Tree, m)
		}
	}
	writeErr := packageWriter(io.MultiWriter(packageFile, hasher), manifest)
	syncErr := packageFile.Sync()
	closeErr := packageFile.Close()
	if writeErr != nil {
		_, _ = r.rollbackLocked(manifest, "package generation failed: "+writeErr.Error())
		return nil, fmt.Errorf("exportflow: generate package: %w", writeErr)
	}
	if syncErr != nil || closeErr != nil {
		reason := fmt.Sprintf("package finalization failed sync=%v close=%v", syncErr, closeErr)
		_, _ = r.rollbackLocked(manifest, reason)
		if syncErr != nil {
			return nil, fmt.Errorf("exportflow: sync package: %w", syncErr)
		}
		return nil, fmt.Errorf("exportflow: close package: %w", closeErr)
	}

	packageInfo, err := os.Stat(packageTmp)
	if err != nil {
		_, _ = r.rollbackLocked(manifest, "cannot stat package: "+err.Error())
		return nil, err
	}
	entries, err := hashZipEntries(packageTmp)
	if err != nil {
		_, _ = r.rollbackLocked(manifest, "cannot hash archive entries: "+err.Error())
		return nil, err
	}
	manifest.Entries = entries
	manifest.PackageSize = packageInfo.Size()
	manifest.PackageSHA256 = hex.EncodeToString(hasher.Sum(nil))

	manifestTmp := filepath.Join(stagingDir, "manifest.json")
	if err := writeJSONAtomic(manifestTmp, manifest); err != nil {
		_, _ = r.rollbackLocked(manifest, "cannot write manifest: "+err.Error())
		return nil, err
	}

	packageDest := filepath.Join(r.root, "downloads", fileName)
	manifestDest := filepath.Join(r.root, "manifests", manifestName)
	if _, err := os.Stat(packageDest); err == nil {
		_, _ = r.rollbackLocked(manifest, "package destination already exists")
		return nil, fmt.Errorf("exportflow: package destination already exists: %s", fileName)
	}
	if _, err := os.Stat(manifestDest); err == nil {
		_, _ = r.rollbackLocked(manifest, "manifest destination already exists")
		return nil, fmt.Errorf("exportflow: manifest destination already exists: %s", manifestName)
	}
	if err := os.Rename(packageTmp, packageDest); err != nil {
		_, _ = r.rollbackLocked(manifest, "commit package rename failed: "+err.Error())
		return nil, fmt.Errorf("exportflow: commit package: %w", err)
	}
	if err := os.Rename(manifestTmp, manifestDest); err != nil {
		_ = os.Remove(packageDest)
		_, _ = r.rollbackLocked(manifest, "commit manifest rename failed: "+err.Error())
		return nil, fmt.Errorf("exportflow: commit manifest: %w", err)
	}

	record := DownloadRecord{Manifest: manifest, CommittedAt: createdAt}
	list.Downloads = append(list.Downloads, record)
	list.Version = 1
	if err := r.writeListLocked(list); err != nil {
		_ = os.Remove(packageDest)
		_ = os.Remove(manifestDest)
		_, _ = r.rollbackLocked(manifest, "download list commit failed: "+err.Error())
		return nil, fmt.Errorf("exportflow: commit download list: %w", err)
	}

	// The list is the authoritative submitted manifest index. The operation
	// record is a convenience audit copy and must not make a committed export
	// appear failed if the audit file cannot be written.
	_ = writeJSONAtomic(filepath.Join(r.root, "operations", exportID+".json"), record)
	_ = os.RemoveAll(stagingDir)

	return &Result{
		Manifest:     manifest,
		Record:       record,
		PackagePath:  packageDest,
		ManifestPath: manifestDest,
	}, nil
}

func (r *Registry) rollbackLocked(manifest Manifest, reason string) (*RollbackRecord, error) {
	record := RollbackRecord{
		SchemaVersion: 1,
		ExportID:      manifest.ExportID,
		CopyID:        manifest.CopyID,
		FileName:      manifest.FileName,
		ManifestName:  manifest.ManifestName,
		Reason:        reason,
		Status:        "rolled_back",
		RolledBackAt:  time.Now().UTC(),
	}
	_ = os.Remove(filepath.Join(r.root, "downloads", manifest.FileName))
	_ = os.Remove(filepath.Join(r.root, "manifests", manifest.ManifestName))
	_ = os.RemoveAll(filepath.Join(r.root, "staging", manifest.ExportID))
	if err := writeJSONAtomic(filepath.Join(r.root, "rollbacks", manifest.ExportID+".json"), record); err != nil {
		return &record, fmt.Errorf("exportflow: write rollback record: %w", err)
	}
	return &record, nil
}

func (r *Registry) loadListLocked() (*DownloadList, error) {
	path := filepath.Join(r.root, listFileName)
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return &DownloadList{Version: 1}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("exportflow: read download list: %w", err)
	}
	var list DownloadList
	if err := json.Unmarshal(b, &list); err != nil {
		return nil, fmt.Errorf("exportflow: decode download list: %w", err)
	}
	if list.Version == 0 {
		list.Version = 1
	}
	return &list, nil
}

func (r *Registry) writeListLocked(list *DownloadList) error {
	return writeJSONAtomic(filepath.Join(r.root, listFileName), list)
}

func writeJSONAtomic(path string, value any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create directory for %s: %w", path, err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("create temp for %s: %w", path, err)
	}
	tmpName := tmp.Name()
	encoder := json.NewEncoder(tmp)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(value); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("encode %s: %w", path, err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("sync %s: %w", path, err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("close %s: %w", path, err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("replace %s: %w", path, err)
	}
	return nil
}

func uniqueFileName(desired string, occupied map[string]bool, exportID string) string {
	if !occupied[desired] {
		return desired
	}
	extension := filepath.Ext(desired)
	base := strings.TrimSuffix(desired, extension)
	identity := SafeIdentityPart(exportID)
	for attempt := 1; ; attempt++ {
		candidate := fmt.Sprintf("%s-%s-%d%s", base, identity, attempt, extension)
		if !occupied[candidate] {
			return candidate
		}
	}
}

// ArchiveLine is the JSONL envelope used by Focalboard board archives.
type ArchiveLine struct {
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
}

// WriteBoardArchive writes a real .boardarchive ZIP containing version, the
// shared manifest and the copied board JSONL tree.
func WriteBoardArchive(w io.Writer, tree BoardTree, manifest Manifest) error {
	zw := zip.NewWriter(w)
	if err := writeZipJSON(zw, "version.json", map[string]any{
		"version": archiveFormatVersion,
		"date":    time.Now().UnixMilli(),
	}); err != nil {
		return err
	}
	if err := writeZipJSON(zw, "export-manifest.json", manifest); err != nil {
		return err
	}
	segment := SafeIdentityPart(tree.Copy.ID)
	if strings.TrimSpace(tree.Copy.ID) == "" {
		return fmt.Errorf("exportflow: copied board id is required")
	}
	boardWriter, err := zw.Create(segment + "/board.jsonl")
	if err != nil {
		return fmt.Errorf("create board jsonl: %w", err)
	}
	for _, node := range tree.Nodes {
		data, err := json.Marshal(node)
		if err != nil {
			return fmt.Errorf("marshal tree node %s: %w", node.ID, err)
		}
		line, err := json.Marshal(ArchiveLine{Type: node.Type, Data: data})
		if err != nil {
			return fmt.Errorf("marshal archive line %s: %w", node.ID, err)
		}
		if _, err := boardWriter.Write(append(line, '\n')); err != nil {
			return fmt.Errorf("write archive line %s: %w", node.ID, err)
		}
	}
	if err := zw.Close(); err != nil {
		return fmt.Errorf("close zip writer: %w", err)
	}
	return nil
}

func writeZipJSON(zw *zip.Writer, name string, value any) error {
	writer, err := zw.Create(name)
	if err != nil {
		return fmt.Errorf("create zip entry %s: %w", name, err)
	}
	encoder := json.NewEncoder(writer)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(value); err != nil {
		return fmt.Errorf("write zip entry %s: %w", name, err)
	}
	return nil
}

func hashZipEntries(path string) ([]EntryHash, error) {
	reader, err := zip.OpenReader(path)
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	entries := make([]EntryHash, 0, len(reader.File))
	for _, file := range reader.File {
		rc, err := file.Open()
		if err != nil {
			return nil, err
		}
		hasher := sha256.New()
		if _, err := io.Copy(hasher, rc); err != nil {
			_ = rc.Close()
			return nil, err
		}
		if err := rc.Close(); err != nil {
			return nil, err
		}
		entries = append(entries, EntryHash{
			Name:   file.Name,
			Size:   int64(file.UncompressedSize64),
			SHA256: hex.EncodeToString(hasher.Sum(nil)),
		})
	}
	return entries, nil
}

// HashFileSHA256 returns the SHA-256 hex digest and size of a file.
func HashFileSHA256(path string) (string, int64, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", 0, err
	}
	hasher := sha256.New()
	if _, err := io.Copy(hasher, file); err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(hasher.Sum(nil)), info.Size(), nil
}
