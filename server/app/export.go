package app

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"sync"

	"github.com/mattermost/focalboard/server/model"
	"github.com/wiggin77/merror"

	"github.com/mattermost/mattermost/server/public/shared/mlog"
)

var (
	newline = []byte{'\n'}
)

// ExportArchive builds an archive containing the requested boards and
// streams it to w.
//
// The archive is assembled fully in memory before any byte is written to w,
// so a failure or an interrupted request can never leave the caller with a
// partial package: either the complete archive is published once, or nothing
// is published at all and the export can be retried safely.
func (a *App) ExportArchive(w io.Writer, opt model.ExportArchiveOptions) (errs error) {
	boards, err := a.getBoardsForArchive(opt.BoardIDs)
	if err != nil {
		return err
	}

	merr := merror.New()
	defer func() {
		errs = merr.ErrorOrNil()
	}()

	// Build the whole archive in a buffer first. Nothing is written to w
	// until the archive is complete and valid, which guarantees that an
	// interrupted or failed export never produces a partial package.
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	var closeOnce sync.Once
	defer func() {
		closeOnce.Do(func() {
			merr.Append(zw.Close())
		})
	}()

	if err := a.writeArchiveVersion(zw); err != nil {
		merr.Append(err)
		return
	}

	for _, board := range boards {
		if err := a.writeArchiveBoard(zw, board, opt); err != nil {
			merr.Append(fmt.Errorf("cannot export board %s: %w", board.ID, err))
			return
		}
	}

	// Close the zip central directory while we are still writing to the
	// buffer. If this fails we return without ever touching w.
	var closeErr error
	closeOnce.Do(func() {
		closeErr = zw.Close()
	})
	if closeErr != nil {
		merr.Append(closeErr)
		return
	}

	// The package is complete: publish it exactly once.
	if _, err := w.Write(buf.Bytes()); err != nil {
		merr.Append(fmt.Errorf("cannot publish archive: %w", err))
		return
	}
	return nil
}

// writeArchiveVersion writes a version file to the zip.
func (a *App) writeArchiveVersion(zw *zip.Writer) error {
	archiveHeader := model.ArchiveHeader{
		Version: archiveVersion,
		Date:    model.GetMillis(),
	}
	b, _ := json.Marshal(&archiveHeader)

	w, err := zw.Create("version.json")
	if err != nil {
		return fmt.Errorf("cannot write archive header: %w", err)
	}

	if _, err := w.Write(b); err != nil {
		return fmt.Errorf("cannot write archive header: %w", err)
	}
	return nil
}

// writeArchiveBoard writes a single board to the archive in a zip directory.
func (a *App) writeArchiveBoard(zw *zip.Writer, board model.Board, opt model.ExportArchiveOptions) error {
	// create a directory per board
	w, err := zw.Create(board.ID + "/board.jsonl")
	if err != nil {
		return err
	}

	// write the board block first
	if err = a.writeArchiveBoardLine(w, board); err != nil {
		return err
	}

	// write the board's blocks
	// TODO: paginate this
	blocks, err := a.GetBlocksForBoard(board.ID)
	if err != nil {
		return err
	}

	// A block must be published once even if the store returns it more than
	// once (for example a nested block reached through multiple parents), and
	// every attachment file must be written once even if several image or
	// attachment blocks reference the same file id.
	seenBlocks := make(map[string]struct{}, len(blocks))
	seenFiles := make(map[string]struct{})
	files := make([]string, 0)
	for _, block := range blocks {
		if _, ok := seenBlocks[block.ID]; ok {
			a.logger.Debug("skipping duplicate block while exporting board",
				mlog.String("boardID", board.ID),
				mlog.String("blockID", block.ID),
			)
			continue
		}
		seenBlocks[block.ID] = struct{}{}

		if err = a.writeArchiveBlockLine(w, block); err != nil {
			return err
		}
		if block.Type == model.TypeImage || block.Type == model.TypeAttachment {
			filename, err2 := extractFilename(block)
			if err2 != nil {
				return err2
			}
			if _, ok := seenFiles[filename]; ok {
				a.logger.Debug("skipping duplicate attachment while exporting board",
					mlog.String("boardID", board.ID),
					mlog.String("filename", filename),
				)
				continue
			}
			seenFiles[filename] = struct{}{}
			files = append(files, filename)
		}
	}

	boardMembers, err := a.GetMembersForBoard(board.ID)
	if err != nil {
		return err
	}

	seenMembers := make(map[string]struct{})
	for _, boardMember := range boardMembers {
		if _, ok := seenMembers[boardMember.UserID]; ok {
			a.logger.Debug("skipping duplicate board member while exporting board",
				mlog.String("boardID", board.ID),
				mlog.String("userID", boardMember.UserID),
			)
			continue
		}
		seenMembers[boardMember.UserID] = struct{}{}

		if err = a.writeArchiveBoardMemberLine(w, boardMember); err != nil {
			return err
		}
	}

	// write the files, each attachment exactly once, after all jsonl lines
	for _, filename := range files {
		if err := a.writeArchiveFile(zw, filename, board.ID, opt); err != nil {
			return fmt.Errorf("cannot write file %s to archive: %w", filename, err)
		}
	}
	return nil
}

// writeArchiveBoardMemberLine writes a single boardMember to the archive.
func (a *App) writeArchiveBoardMemberLine(w io.Writer, boardMember *model.BoardMember) error {
	bm, err := json.Marshal(&boardMember)
	if err != nil {
		return err
	}
	line := model.ArchiveLine{
		Type: "boardMember",
		Data: bm,
	}

	bm, err = json.Marshal(&line)
	if err != nil {
		return err
	}

	_, err = w.Write(bm)
	if err != nil {
		return err
	}

	_, err = w.Write(newline)
	return err
}

// writeArchiveBlockLine writes a single block to the archive.
func (a *App) writeArchiveBlockLine(w io.Writer, block *model.Block) error {
	b, err := json.Marshal(&block)
	if err != nil {
		return err
	}
	line := model.ArchiveLine{
		Type: "block",
		Data: b,
	}

	b, err = json.Marshal(&line)
	if err != nil {
		return err
	}

	_, err = w.Write(b)
	if err != nil {
		return err
	}

	// jsonl files need a newline
	_, err = w.Write(newline)
	return err
}

// writeArchiveBlockLine writes a single block to the archive.
func (a *App) writeArchiveBoardLine(w io.Writer, board model.Board) error {
	b, err := json.Marshal(&board)
	if err != nil {
		return err
	}
	line := model.ArchiveLine{
		Type: "board",
		Data: b,
	}

	b, err = json.Marshal(&line)
	if err != nil {
		return err
	}

	_, err = w.Write(b)
	if err != nil {
		return err
	}

	// jsonl files need a newline
	_, err = w.Write(newline)
	return err
}

// writeArchiveFile writes a single file to the archive.
func (a *App) writeArchiveFile(zw *zip.Writer, filename string, boardID string, opt model.ExportArchiveOptions) error {
	dest, err := zw.Create(boardID + "/" + filename)
	if err != nil {
		return err
	}

	_, fileReader, err := a.GetFile(opt.TeamID, boardID, filename)
	if err != nil && !model.IsErrNotFound(err) {
		return err
	}
	if err != nil {
		// just log this; image file is missing but we'll still export an equivalent board
		a.logger.Error("image file missing for export",
			mlog.String("filename", filename),
			mlog.String("team_id", opt.TeamID),
			mlog.String("board_id", boardID),
		)
		return nil
	}
	defer fileReader.Close()

	_, err = io.Copy(dest, fileReader)
	return err
}

// getBoardsForArchive fetches all the specified boards.
func (a *App) getBoardsForArchive(boardIDs []string) ([]model.Board, error) {
	boards := make([]model.Board, 0, len(boardIDs))

	for _, id := range boardIDs {
		b, err := a.GetBoard(id)
		if err != nil {
			return nil, fmt.Errorf("could not fetch board %s: %w", id, err)
		}

		boards = append(boards, *b)
	}
	return boards, nil
}

func extractFilename(block *model.Block) (string, error) {
	f, ok := block.Fields["fileId"]
	if !ok {
		f, ok = block.Fields["attachmentId"]
		if !ok {
			return "", model.ErrInvalidImageBlock
		}
	}

	filename, ok := f.(string)
	if !ok {
		return "", model.ErrInvalidImageBlock
	}
	return filename, nil
}
