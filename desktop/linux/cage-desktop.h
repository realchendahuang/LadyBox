/* Shared declarations for the native Linux Cage desktop host. */
#ifndef CAGE_DESKTOP_H
#define CAGE_DESKTOP_H

#define _POSIX_C_SOURCE 200809L
#include <gtk/gtk.h>
#include <webkit2/webkit2.h>
#include <json-glib/json-glib.h>
#include <glib/gstdio.h>
#include <unistd.h>
#include <string.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <math.h>

#ifndef CAGE_VERSION
#define CAGE_VERSION "development"
#endif
#ifndef CAGE_CLIENT_ONLY
#define CAGE_CLIENT_ONLY 0
#endif
#define MAX_THEME (256 * 1024)
#define MAX_MESSAGE (2 * 1024 * 1024)

typedef struct {
    GtkApplication *application;
    GtkWidget *window, *stack, *status, *retry, *existing, *complete;
    WebKitWebView *web;
    WebKitUserContentManager *content;
    char *backend, *profile, *token, *smoke_output, *web_data, *web_cache;
    const char *storage_phase, *storage_marker;
    int port, ide_port, result;
    gboolean bootstrapping, needs_update, ready, picker_open, smoke_started, navigation_failed;
    gboolean initial_dark;
} Cage;

typedef struct {
    WebKitScriptMessageReply *reply;
    JSCContext *context;
    gboolean sync;
    guint64 revision, generation;
    char *connection;
    GPtrArray *clipboard_paths;
} PendingReply;

typedef void (*BackendCallback)(JsonObject *, const GError *, gpointer);

extern Cage app;
extern guint64 cage_clipboard_generation;

/* JSON and script reply helpers (cage-json.c) */
const char *cage_text_member(JsonObject *object, const char *name);
char *cage_json_text(JsonNode *node);
char *cage_quote(const char *value);
void cage_reply_json(WebKitScriptMessageReply *reply, JSCContext *context, const char *json);
void cage_reply_string(WebKitScriptMessageReply *reply, JSCContext *context, const char *text);
void cage_reply_error(WebKitScriptMessageReply *reply, const char *message);
PendingReply *cage_pending_reply(WebKitScriptMessageReply *reply, JSCContext *context);
void cage_pending_free(PendingReply *pending);

/* Backend process, diagnostics, updates, and session refresh (cage-backend.c) */
void cage_diagnostic_event(const char *message);
void cage_diagnostic_glib(const gchar *domain, GLogLevelFlags level, const gchar *message, gpointer data);
void cage_backend_arguments_limited(const char *const *args, guint seconds, gsize output_limit, BackendCallback callback, gpointer data);
void cage_backend_arguments(const char *const *args, guint seconds, BackendCallback callback, gpointer data);
void cage_backend(const char *action, const char *option, BackendCallback callback, gpointer data);
void cage_backend_reply_finished(JsonObject *object, const GError *error, gpointer data);
void cage_reply_update_state(WebKitScriptMessageReply *reply, JSCContext *context);
void cage_update_check(WebKitScriptMessageReply *reply, JSCContext *context);
void cage_session_refreshed(JsonObject *object, const GError *error, gpointer data);

/* Clipboard, file selections, and upload handlers (cage-clipboard.c) */
guint64 cage_clipboard_current_revision(void);
void cage_clipboard_remove_reader(GPtrArray *paths);
void cage_clipboard_cache_ignored(JsonObject *object, const GError *error, gpointer data);
void cage_clipboard_read(WebKitScriptMessageReply *reply, JSCContext *context);
void cage_clipboard_read_content(WebKitScriptMessageReply *reply, JSCContext *context);
void cage_clipboard_sync_read(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context);
void cage_clipboard_sync_write(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context);
void cage_clipboard_sync_release(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context);
void cage_clipboard_write(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context);
void cage_handle_choose_upload_files(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context);
void cage_handle_upload_host_files(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context);

/* WebKit JS native bridge (cage-bridge.c) */
void cage_bridge_install(void);
gboolean cage_bridge_received(WebKitUserContentManager *manager, JSCValue *value, WebKitScriptMessageReply *reply, gpointer data);

/* Desktop window, policy, bootstrap, input, and smoke lifecycle (cage-desktop.c) */
gboolean cage_valid_workbench(const char *raw, int expected_port, gboolean entry);
gboolean cage_valid_subframe(const char *raw, int workbench_port, int ide_port, const char *main_uri);
char *cage_choose_file(GtkFileChooserAction kind, const char *title, const char *filename);
void cage_bootstrap(const char *option);
void cage_request_quit(void);
void cage_start_smoke_if_needed(void);
gboolean cage_input_handle(JsonObject *request);

#endif
