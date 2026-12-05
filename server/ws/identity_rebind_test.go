package ws

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/gorilla/websocket"
	"github.com/mattermost/focalboard/server/auth"
	"github.com/mattermost/focalboard/server/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/stretchr/testify/require"
)

type identityTestAuth struct {
	tokens     map[string]string
	teamAccess map[string]bool
}

var _ auth.AuthInterface = (*identityTestAuth)(nil)

func (a *identityTestAuth) GetSession(token string) (*model.Session, error) {
	if userID, ok := a.tokens[token]; ok {
		return &model.Session{UserID: userID}, nil
	}
	return nil, errors.New("invalid session token")
}

func (a *identityTestAuth) IsValidReadToken(string, string) (bool, error) {
	return false, nil
}

func (a *identityTestAuth) DoesUserHaveTeamAccess(userID, teamID string) bool {
	return a.teamAccess[userID+"\x00"+teamID]
}

type identityTestStore struct {
	members map[string][]*model.BoardMember
	blocks  map[string]*model.Block
}

func (s *identityTestStore) GetBlock(blockID string) (*model.Block, error) {
	if block, ok := s.blocks[blockID]; ok {
		return block, nil
	}
	return nil, errors.New("block not found")
}

func (s *identityTestStore) GetMembersForBoard(boardID string) ([]*model.BoardMember, error) {
	return s.members[boardID], nil
}

type pipeAddr struct{}

func (pipeAddr) Network() string { return "in-memory-pipe" }
func (pipeAddr) String() string  { return "in-memory-pipe" }

type pipeListener struct {
	conns  chan net.Conn
	closed chan struct{}
}

func newPipeListener() *pipeListener {
	return &pipeListener{
		conns:  make(chan net.Conn, 1),
		closed: make(chan struct{}),
	}
}

func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case conn := <-l.conns:
		return conn, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *pipeListener) Close() error {
	select {
	case <-l.closed:
	default:
		close(l.closed)
	}
	return nil
}

func (l *pipeListener) Addr() net.Addr { return pipeAddr{} }

func startIdentityPipeServer(t *testing.T, server *Server) *pipeListener {
	t.Helper()

	listener := newPipeListener()
	router := mux.NewRouter()
	server.RegisterRoutes(router)
	httpServer := &http.Server{Handler: router}

	go func() { _ = httpServer.Serve(listener) }()

	t.Cleanup(func() {
		_ = httpServer.Close()
		_ = listener.Close()
	})

	return listener
}

func dialIdentityPipeWS(t *testing.T, listener *pipeListener) *websocket.Conn {
	t.Helper()

	dialer := &websocket.Dialer{
		HandshakeTimeout: 5 * time.Second,
		NetDial: func(string, string) (net.Conn, error) {
			serverConn, clientConn := net.Pipe()
			select {
			case listener.conns <- serverConn:
				return clientConn, nil
			case <-listener.closed:
				_ = serverConn.Close()
				_ = clientConn.Close()
				return nil, net.ErrClosed
			}
		},
	}

	conn, _, err := dialer.Dial("ws://identity-pipe.local/ws", nil)
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

type wsMessageRecorder struct {
	mu       sync.Mutex
	messages []map[string]any
}

func startWSMessageRecorder(t *testing.T, conn *websocket.Conn) *wsMessageRecorder {
	t.Helper()

	recorder := &wsMessageRecorder{}

	go func() {
		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				return
			}

			var message map[string]any
			if err := json.Unmarshal(data, &message); err == nil {
				recorder.mu.Lock()
				recorder.messages = append(recorder.messages, message)
				recorder.mu.Unlock()
			}
		}
	}()

	return recorder
}

func (r *wsMessageRecorder) snapshot() []map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]map[string]any(nil), r.messages...)
}

func (r *wsMessageRecorder) countBlockUpdate(action, blockID string) int {
	count := 0
	for _, message := range r.snapshot() {
		if message["action"] != action {
			continue
		}
		block, _ := message["block"].(map[string]any)
		if block != nil && block["id"] == blockID {
			count++
		}
	}
	return count
}

func sendIdentityWSCommand(t *testing.T, conn *websocket.Conn, command map[string]any) {
	t.Helper()
	data, err := json.Marshal(command)
	require.NoError(t, err)
	require.NoError(t, conn.WriteMessage(websocket.TextMessage, data))
}

func identityUserListeners(server *Server, userID string) []*websocketSession {
	server.mu.RLock()
	defer server.mu.RUnlock()
	return append([]*websocketSession(nil), server.listenersByUserID[userID]...)
}

func identityTeamListeners(server *Server, teamID string) []*websocketSession {
	server.mu.RLock()
	defer server.mu.RUnlock()
	return append([]*websocketSession(nil), server.listenersByTeam[teamID]...)
}

func identitySessionTeamCount(server *Server, session *websocketSession) int {
	server.mu.RLock()
	defer server.mu.RUnlock()
	return len(session.teams)
}

func TestWebSocketAccountSwitchRebindsIdentityAndVerifiesBoardActivity(t *testing.T) {
	const (
		userA     = "user-a-old-account"
		userB     = "user-b-new-account"
		tokenA    = "token-a"
		tokenB    = "token-b"
		teamOld   = "team-old-no-longer-authorized"
		teamNew   = "team-new-current"
		boardOld  = "board-old"
		boardNew  = "board-new"
		cardOld   = "card-old-update"
		cardOne   = "card-new-1"
		cardTwo   = "card-new-2"
		actionUpd = websocketActionUpdateBlock
	)

	authService := &identityTestAuth{
		tokens: map[string]string{
			tokenA: userA,
			tokenB: userB,
		},
		teamAccess: map[string]bool{
			userA + "\x00" + teamOld: true,
			userB + "\x00" + teamNew: true,
		},
	}
	store := &identityTestStore{
		members: map[string][]*model.BoardMember{
			boardNew: {{UserID: userB, BoardID: boardNew}},
		},
		blocks: map[string]*model.Block{
			cardOne: {ID: cardOne, BoardID: boardNew},
			cardTwo: {ID: cardTwo, BoardID: boardNew},
		},
	}
	server := NewServer(authService, "", false, mlog.CreateConsoleTestLogger(t), store)
	listener := startIdentityPipeServer(t, server)

	// The same browser tab opens one WebSocket and authenticates as user A.
	tabConn := dialIdentityPipeWS(t, listener)
	tabActivity := startWSMessageRecorder(t, tabConn)
	sendIdentityWSCommand(t, tabConn, map[string]any{"action": websocketActionAuth, "token": tokenA})
	require.Eventually(t, func() bool {
		return len(identityUserListeners(server, userA)) == 1
	}, time.Second, 10*time.Millisecond)
	tabSession := identityUserListeners(server, userA)[0]

	// A duplicate AUTH for the same account is idempotent and must not rebuild
	// or clear the connection's subscriptions.
	sendIdentityWSCommand(t, tabConn, map[string]any{"action": websocketActionAuth, "token": tokenA})
	sendIdentityWSCommand(t, tabConn, map[string]any{"action": websocketActionSubscribeTeam, "teamId": teamOld})
	require.Eventually(t, func() bool {
		return len(identityTeamListeners(server, teamOld)) == 1 && identitySessionTeamCount(server, tabSession) == 1
	}, time.Second, 10*time.Millisecond)
	require.Len(t, identityUserListeners(server, userA), 1)

	// A second session is already logged in as user B and subscribed to the
	// current team/board. It is the independent cross-check for the switched tab.
	secondConn := dialIdentityPipeWS(t, listener)
	secondActivity := startWSMessageRecorder(t, secondConn)
	sendIdentityWSCommand(t, secondConn, map[string]any{"action": websocketActionAuth, "token": tokenB})
	require.Eventually(t, func() bool {
		return len(identityUserListeners(server, userB)) == 1
	}, time.Second, 10*time.Millisecond)
	sendIdentityWSCommand(t, secondConn, map[string]any{"action": websocketActionSubscribeTeam, "teamId": teamNew})
	require.Eventually(t, func() bool {
		return len(identityTeamListeners(server, teamNew)) == 1
	}, time.Second, 10*time.Millisecond)

	// Re-login in the same tab as B sends a new AUTH over the reused socket.
	// The server must rebind the session and remove A's team index/subscriptions.
	sendIdentityWSCommand(t, tabConn, map[string]any{"action": websocketActionAuth, "token": tokenB})
	require.Eventually(t, func() bool {
		return len(identityUserListeners(server, userA)) == 0 &&
			len(identityUserListeners(server, userB)) == 2 &&
			len(identityTeamListeners(server, teamOld)) == 0 &&
			identitySessionTeamCount(server, tabSession) == 0
	}, 2*time.Second, 10*time.Millisecond, "reused tab was not rebound and old indexes were not cleaned")
	require.Equal(t, userB, tabSession.userID)
	require.Contains(t, identityUserListeners(server, userB), tabSession)

	// An update for the old team/board must no longer reach the reused tab.
	server.BroadcastBlockChange(teamOld, &model.Block{ID: cardOld, BoardID: boardOld})
	time.Sleep(200 * time.Millisecond)
	require.Equal(t, 0, tabActivity.countBlockUpdate(actionUpd, cardOld))

	// The switched tab resubscribes to B's current team after the identity bind.
	sendIdentityWSCommand(t, tabConn, map[string]any{"action": websocketActionSubscribeTeam, "teamId": teamNew})
	require.Eventually(t, func() bool {
		return len(identityTeamListeners(server, teamNew)) == 2
	}, time.Second, 10*time.Millisecond)

	// Board activity is published through the normal block-change stream. Both
	// the switched tab and B's independent second session receive exactly one
	// copy of the first update.
	server.BroadcastBlockChange(teamNew, &model.Block{ID: cardOne, BoardID: boardNew})
	require.Eventually(t, func() bool {
		return tabActivity.countBlockUpdate(actionUpd, cardOne) == 1 &&
			secondActivity.countBlockUpdate(actionUpd, cardOne) == 1
	}, 2*time.Second, 10*time.Millisecond)

	// The switched tab is disconnected once after the account switch. Its
	// session and team/user indexes must be removed while the second B session
	// remains live.
	require.NoError(t, tabConn.Close())
	require.Eventually(t, func() bool {
		return len(identityTeamListeners(server, teamNew)) == 1 &&
			len(identityUserListeners(server, userB)) == 1
	}, 2*time.Second, 10*time.Millisecond, "disconnected switched tab remained in indexes")
	require.Equal(t, 1, secondActivity.countBlockUpdate(actionUpd, cardOne))

	// A normal reconnect as the same user creates a fresh socket and resubscribes.
	// The next board event must be delivered once to the reconnecting tab and
	// once to the untouched second session; there must be no duplicated notice.
	reconnectedConn := dialIdentityPipeWS(t, listener)
	reconnectedActivity := startWSMessageRecorder(t, reconnectedConn)
	sendIdentityWSCommand(t, reconnectedConn, map[string]any{"action": websocketActionAuth, "token": tokenB})
	require.Eventually(t, func() bool {
		return len(identityUserListeners(server, userB)) == 2
	}, time.Second, 10*time.Millisecond)
	sendIdentityWSCommand(t, reconnectedConn, map[string]any{"action": websocketActionSubscribeTeam, "teamId": teamNew})
	require.Eventually(t, func() bool {
		return len(identityTeamListeners(server, teamNew)) == 2
	}, time.Second, 10*time.Millisecond)

	server.BroadcastBlockChange(teamNew, &model.Block{ID: cardTwo, BoardID: boardNew})
	require.Eventually(t, func() bool {
		return reconnectedActivity.countBlockUpdate(actionUpd, cardTwo) == 1 &&
			secondActivity.countBlockUpdate(actionUpd, cardTwo) == 1
	}, 2*time.Second, 10*time.Millisecond)
	require.Equal(t, 1, secondActivity.countBlockUpdate(actionUpd, cardTwo))
	require.Equal(t, 1, reconnectedActivity.countBlockUpdate(actionUpd, cardTwo))
}
