#include "cage-desktop.h"

typedef struct { GPtrArray *paths; gint64 expires; } FileSelection;
typedef struct { GPtrArray *paths; gboolean pending, releasing; } ClipboardCopy;
typedef struct { char *id; PendingReply *discarded; } ClipboardDisposal;

static GHashTable *file_selections;
static guint64 clipboard_revision = 1;
guint64 cage_clipboard_generation = 0;
static gboolean clipboard_watching = FALSE;
static GHashTable *clipboard_copies;
static GPtrArray *clipboard_readers;
static gboolean clipboard_cache_loaded = FALSE, clipboard_cache_collecting = FALSE;

static void clipboard_cache_watch(void);

static void clipboard_changed(GtkClipboard *clipboard, GdkEventOwnerChange *event, gpointer data) {
    (void)clipboard; (void)event; (void)data; clipboard_revision++;
}

guint64 cage_clipboard_current_revision(void) {
    clipboard_cache_watch();
    if (!clipboard_watching) {
        g_signal_connect(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), "owner-change", G_CALLBACK(clipboard_changed), NULL);
        clipboard_watching = TRUE;
    }
    return clipboard_revision;
}

void cage_clipboard_remove_reader(GPtrArray *paths) {
    if (clipboard_readers) g_ptr_array_remove(clipboard_readers, paths);
}

void cage_clipboard_cache_ignored(JsonObject *object, const GError *error, gpointer data) {
    (void)object; (void)error; (void)data;
}

static void clipboard_received(GtkClipboard *clipboard, const gchar *text, gpointer data) {
    (void)clipboard;
    PendingReply *pending = data;
    if (text && strlen(text) > MAX_MESSAGE) cage_reply_error(pending->reply, "剪贴板内容超过 2 MB。");
    else cage_reply_string(pending->reply, pending->context, text ? text : "");
    cage_pending_free(pending);
}

static void clipboard_content_text(GtkClipboard *clipboard, const gchar *text, gpointer data) {
    (void)clipboard;
    PendingReply *pending = data;
    if (text && strlen(text) > MAX_MESSAGE) cage_reply_error(pending->reply, "剪贴板内容超过 2 MB。");
    else {
        char *quoted = cage_quote(text ? text : "");
        char *json = pending->sync ? g_strdup_printf("{\"text\":%s,\"revision\":%lu}", quoted, (unsigned long)pending->revision) : g_strdup_printf("{\"text\":%s}", quoted);
        cage_reply_json(pending->reply, pending->context, json);
        g_free(json); g_free(quoted);
    }
    cage_pending_free(pending);
}

static void clipboard_content_image(GtkClipboard *clipboard, GdkPixbuf *image, gpointer data) {
    PendingReply *pending = data;
    if (!image) {
        gtk_clipboard_request_text(clipboard, clipboard_content_text, pending);
        return;
    }
    gchar *buffer = NULL;
    gsize length = 0;
    if ((gint64)gdk_pixbuf_get_width(image) * gdk_pixbuf_get_height(image) > 40000000 ||
        !gdk_pixbuf_save_to_buffer(image, &buffer, &length, "png", NULL, NULL) || length > 20 * 1024 * 1024) {
        cage_reply_error(pending->reply, "图片不能超过 20 MB 或 4000 万像素。");
    } else {
        char *encoded = g_base64_encode((const guchar *)buffer, length);
        char *json = pending->sync ? g_strdup_printf("{\"png\":\"%s\",\"revision\":%lu}", encoded, (unsigned long)pending->revision) : g_strdup_printf("{\"png\":\"%s\"}", encoded);
        cage_reply_json(pending->reply, pending->context, json);
        g_free(json); g_free(encoded);
    }
    g_free(buffer);
    cage_pending_free(pending);
}

static void file_selection_free(gpointer data) {
    FileSelection *selection = data;
    g_ptr_array_unref(selection->paths);
    g_free(selection);
}

static char *remember_files(GPtrArray *paths, GError **error) {
    if (!paths->len || paths->len > 100) {
        g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_INVALID_ARGUMENT, "请选择 1 至 100 个文件。");
        return NULL;
    }
    for (guint i = 0; i < paths->len; i++) {
        const char *path = g_ptr_array_index(paths, i);
        GStatBuf info;
        if (!g_path_is_absolute(path) || g_lstat(path, &info) != 0 || !S_ISREG(info.st_mode)) {
            g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_INVALID_ARGUMENT, "请选择本机普通文件，暂不支持文件夹或链接。");
            return NULL;
        }
        if (info.st_size > 2LL * 1024 * 1024 * 1024) {
            g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_INVALID_ARGUMENT, "每个文件不能超过 2 GB。");
            return NULL;
        }
    }
    if (!file_selections) file_selections = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, file_selection_free);
    gint64 now = g_get_monotonic_time();
    GHashTableIter iter; gpointer key, value;
    g_hash_table_iter_init(&iter, file_selections);
    while (g_hash_table_iter_next(&iter, &key, &value))
        if (((FileSelection *)value)->expires <= now) g_hash_table_iter_remove(&iter);
    if (g_hash_table_size(file_selections) >= 16) {
        gpointer oldest_key = NULL; gint64 oldest_time = G_MAXINT64;
        g_hash_table_iter_init(&iter, file_selections);
        while (g_hash_table_iter_next(&iter, &key, &value)) {
            if (((FileSelection *)value)->expires < oldest_time) { oldest_key = key; oldest_time = ((FileSelection *)value)->expires; }
        }
        g_hash_table_remove(file_selections, oldest_key);
    }
    FileSelection *selection = g_new0(FileSelection, 1);
    selection->paths = g_ptr_array_ref(paths); selection->expires = now + 600 * G_USEC_PER_SEC;
    char *id = g_uuid_string_random();
    g_hash_table_insert(file_selections, id, selection);
    return g_strdup_printf("{\"fileSelection\":\"%s\",\"count\":%u}", id, paths->len);
}

static void reply_selected_uris(char **uris, PendingReply *pending) {
    GPtrArray *paths = g_ptr_array_new_with_free_func(g_free);
    GError *error = NULL;
    for (guint i = 0; uris[i]; i++) {
        char *hostname = NULL;
        char *path = g_filename_from_uri(uris[i], &hostname, NULL);
        if (!path || (hostname && *hostname && strcmp(hostname, "localhost"))) {
            g_free(path); g_free(hostname);
            g_set_error_literal(&error, G_IO_ERROR, G_IO_ERROR_INVALID_ARGUMENT, "请选择本机文件。");
            break;
        }
        g_free(hostname); g_ptr_array_add(paths, path);
    }
    if (!error && pending->sync) {
        if (!clipboard_readers) clipboard_readers = g_ptr_array_new();
        pending->clipboard_paths = g_ptr_array_ref(paths);
        g_ptr_array_add(clipboard_readers, pending->clipboard_paths);
        const char **args = g_new0(const char *, paths->len + 7);
        args[0] = app.backend; args[1] = "clipboard-files"; args[2] = "--json"; args[3] = "--connection"; args[4] = pending->connection; args[5] = "send";
        for (guint i = 0; i < paths->len; i++) args[i + 6] = g_ptr_array_index(paths, i);
        cage_backend_arguments(args, 1800, cage_backend_reply_finished, pending);
        g_free(args); g_ptr_array_unref(paths); return;
    }
    char *json = error ? NULL : remember_files(paths, &error);
    if (error) cage_reply_error(pending->reply, error->message);
    else cage_reply_json(pending->reply, pending->context, json);
    g_free(json); g_clear_error(&error); g_ptr_array_unref(paths); cage_pending_free(pending);
}

static void clipboard_gnome_files(GtkClipboard *clipboard, GtkSelectionData *selection, gpointer data) {
    gint length = gtk_selection_data_get_length(selection);
    if (length <= 0) { gtk_clipboard_request_image(clipboard, clipboard_content_image, data); return; }
    if (length > MAX_MESSAGE) {
        PendingReply *pending = data; cage_reply_error(pending->reply, "剪贴板文件列表过大。"); cage_pending_free(pending); return;
    }
    char *text = g_strndup((const char *)gtk_selection_data_get_data(selection), length);
    char *start = strchr(text, '\n');
    char **uris = start ? g_uri_list_extract_uris(start + 1) : NULL;
    if (uris && uris[0]) reply_selected_uris(uris, data);
    else { PendingReply *pending = data; cage_reply_error(pending->reply, "剪贴板文件列表无效，请重新复制文件。"); cage_pending_free(pending); }
    g_strfreev(uris); g_free(text);
}

static void clipboard_file_uris(GtkClipboard *clipboard, gchar **uris, gpointer data) {
    if (uris && uris[0]) reply_selected_uris(uris, data);
    else gtk_clipboard_request_contents(clipboard, gdk_atom_intern_static_string("x-special/gnome-copied-files"), clipboard_gnome_files, data);
}

static void clipboard_sync_reply(PendingReply *pending, gboolean superseded) {
    gdk_display_sync(gdk_display_get_default());
    while (g_main_context_iteration(NULL, FALSE)) { }
    char *json = g_strdup_printf("{\"revision\":%lu,\"superseded\":%s}", (unsigned long)cage_clipboard_current_revision(), superseded ? "true" : "false");
    cage_reply_json(pending->reply, pending->context, json); g_free(json); cage_pending_free(pending);
}

static void clipboard_cache_command(const char *action, const char *id, BackendCallback callback, gpointer data) {
    char *quoted = cage_quote(id ? id : "");
    char *request = g_strdup_printf("{\"action\":\"%s\",\"cache_id\":%s}", action, quoted);
    const char *args[] = {app.backend, "clipboard-files", "--json", "cache", request, NULL};
    cage_backend_arguments_limited(args, 10, 30 << 20, callback, data);
    g_free(request); g_free(quoted);
}

static void clipboard_copy_free(gpointer data) { ClipboardCopy *copy = data; g_ptr_array_unref(copy->paths); g_free(copy); }

static void clipboard_cache_remember(JsonObject *object, gboolean pending) {
    const char *id = cage_text_member(object, "cache_id");
    JsonArray *paths = json_object_has_member(object, "paths") ? json_object_get_array_member(object, "paths") : NULL;
    if (!*id || !paths || !json_array_get_length(paths) || g_hash_table_contains(clipboard_copies, id)) return;
    ClipboardCopy *copy = g_new0(ClipboardCopy, 1);
    copy->pending = pending;
    copy->paths = g_ptr_array_new_with_free_func(g_free);
    for (guint i = 0; i < json_array_get_length(paths); i++) g_ptr_array_add(copy->paths, g_strdup(json_array_get_string_element(paths, i)));
    g_hash_table_insert(clipboard_copies, g_strdup(id), copy);
}

static void clipboard_cache_released(JsonObject *object, const GError *error, gpointer data) {
    (void)object;
    ClipboardDisposal *disposal = data;
    ClipboardCopy *copy = g_hash_table_lookup(clipboard_copies, disposal->id);
    if (copy) { copy->releasing = FALSE; if (!error) g_hash_table_remove(clipboard_copies, disposal->id); }
    if (disposal->discarded) clipboard_sync_reply(disposal->discarded, TRUE);
    g_free(disposal->id); g_free(disposal);
}

static void clipboard_cache_release(const char *id, PendingReply *discarded) {
    if (!id || !*id) { if (discarded) clipboard_sync_reply(discarded, TRUE); return; }
    ClipboardCopy *copy = g_hash_table_lookup(clipboard_copies, id);
    if (copy) { copy->releasing = TRUE; copy->pending = FALSE; }
    ClipboardDisposal *disposal = g_new0(ClipboardDisposal, 1);
    disposal->id = g_strdup(id); disposal->discarded = discarded;
    clipboard_cache_command("release", id, clipboard_cache_released, disposal);
}

static gboolean clipboard_cache_referenced(GPtrArray *selected, GPtrArray *owned) {
    if (!selected) return FALSE;
    char *root = g_path_get_dirname(g_ptr_array_index(owned, 0));
    char *prefix = g_strconcat(root, G_DIR_SEPARATOR_S, NULL);
    gboolean found = FALSE;
    for (guint i = 0; i < selected->len && !found; i++) {
        const char *path = g_ptr_array_index(selected, i);
        char *parent = g_strconcat(path, G_DIR_SEPARATOR_S, NULL);
        found = !strcmp(path, root) || g_str_has_prefix(path, prefix) || g_str_has_prefix(root, parent);
        g_free(parent);
    }
    g_free(root); g_free(prefix); return found;
}

static void clipboard_cache_collect_uris(char **uris, guint64 revision) {
    clipboard_cache_collecting = FALSE;
    if (revision != clipboard_revision) return;
    GPtrArray *selected = g_ptr_array_new_with_free_func(g_free);
    for (guint i = 0; uris && uris[i]; i++) {
        char *path = g_filename_from_uri(uris[i], NULL, NULL);
        if (!path) { g_ptr_array_unref(selected); return; }
        g_ptr_array_add(selected, path);
    }
    GHashTableIter iterator; gpointer key, value;
    g_hash_table_iter_init(&iterator, clipboard_copies);
    while (g_hash_table_iter_next(&iterator, &key, &value)) {
        ClipboardCopy *copy = value;
        gboolean referenced = copy->pending || copy->releasing || clipboard_cache_referenced(selected, copy->paths);
        for (guint i = 0; clipboard_readers && i < clipboard_readers->len && !referenced; i++)
            referenced = clipboard_cache_referenced(g_ptr_array_index(clipboard_readers, i), copy->paths);
        if (!referenced) clipboard_cache_release(key, NULL);
    }
    g_ptr_array_unref(selected);
}

static void clipboard_cache_gnome(GtkClipboard *clipboard, GtkSelectionData *selection, gpointer data) {
    (void)clipboard;
    guint64 revision = *(guint64 *)data;
    gint length = gtk_selection_data_get_length(selection);
    if (length > MAX_MESSAGE) { clipboard_cache_collecting = FALSE; g_free(data); return; }
    char *text = length > 0 ? g_strndup((const char *)gtk_selection_data_get_data(selection), length) : NULL;
    char *start = text ? strchr(text, '\n') : NULL;
    char **uris = start ? g_uri_list_extract_uris(start + 1) : NULL;
    clipboard_cache_collect_uris(uris, revision);
    g_strfreev(uris); g_free(text); g_free(data);
}

static void clipboard_cache_uris(GtkClipboard *clipboard, gchar **uris, gpointer data) {
    if (!uris) { gtk_clipboard_request_contents(clipboard, gdk_atom_intern_static_string("x-special/gnome-copied-files"), clipboard_cache_gnome, data); return; }
    clipboard_cache_collect_uris(uris, *(guint64 *)data); g_free(data);
}

static gboolean clipboard_cache_tick(gpointer data) {
    (void)data;
    if (!clipboard_cache_loaded || clipboard_cache_collecting || !g_hash_table_size(clipboard_copies)) return G_SOURCE_CONTINUE;
    clipboard_cache_collecting = TRUE;
    guint64 *revision = g_new(guint64, 1); *revision = clipboard_revision;
    gtk_clipboard_request_uris(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), clipboard_cache_uris, revision);
    return G_SOURCE_CONTINUE;
}

static void clipboard_cache_loaded_reply(JsonObject *object, const GError *error, gpointer data) {
    (void)data;
    clipboard_cache_loaded = TRUE;
    if (error || !object || !json_object_has_member(object, "selections")) return;
    JsonArray *items = json_object_get_array_member(object, "selections");
    for (guint i = 0; items && i < json_array_get_length(items); i++) clipboard_cache_remember(json_array_get_object_element(items, i), FALSE);
    clipboard_cache_tick(NULL);
}

static void clipboard_cache_watch(void) {
    if (clipboard_copies) return;
    clipboard_copies = g_hash_table_new_full(g_str_hash, g_str_equal, g_free, clipboard_copy_free);
    g_timeout_add_seconds(1, clipboard_cache_tick, NULL);
    clipboard_cache_command("list", "", clipboard_cache_loaded_reply, NULL);
}

static void clipboard_sync_provide(GtkClipboard *clipboard, GtkSelectionData *selection, guint info, gpointer data) {
    (void)clipboard; char **payload = data;
    gtk_selection_data_set(selection, gdk_atom_intern_static_string(info ? "x-special/gnome-copied-files" : "text/uri-list"), 8, (const guchar *)payload[info], strlen(payload[info]));
}

static void clipboard_sync_clear(GtkClipboard *clipboard, gpointer data) { (void)clipboard; g_strfreev(data); }

static void clipboard_files_received(JsonObject *object, const GError *error, gpointer data) {
    PendingReply *pending = data;
    if (error) { clipboard_cache_command("list", "", clipboard_cache_loaded_reply, NULL); cage_reply_error(pending->reply, error->message); cage_pending_free(pending); return; }
    clipboard_cache_watch(); clipboard_cache_remember(object, TRUE);
    const char *cache = cage_text_member(object, "cache_id");
    if (pending->generation != cage_clipboard_generation || pending->revision != cage_clipboard_current_revision()) { clipboard_cache_release(cache, pending); return; }
    JsonArray *paths = json_object_get_array_member(object, "paths");
    if (!paths || !json_array_get_length(paths)) { clipboard_cache_release(cache, NULL); cage_reply_error(pending->reply, "剪贴板文件读取失败。"); cage_pending_free(pending); return; }
    GString *text = g_string_new("copy\n"), *uris = g_string_new("");
    for (guint i = 0; i < json_array_get_length(paths); i++) {
        char *uri = g_filename_to_uri(json_array_get_string_element(paths, i), NULL, NULL);
        if (!uri) { clipboard_cache_release(cache, NULL); g_string_free(text, TRUE); g_string_free(uris, TRUE); cage_reply_error(pending->reply, "剪贴板文件位置无效。"); cage_pending_free(pending); return; }
        g_string_append_printf(text, "%s\n", uri); g_string_append_printf(uris, "%s\r\n", uri); g_free(uri);
    }
    /* GTK copies these values into an owned provider, including native file
       manager targets. Use the selection callbacks below for both formats. */
    GtkTargetEntry targets[] = {{"text/uri-list", 0, 0}, {"x-special/gnome-copied-files", 0, 1}};
    char **payload = g_new0(char *, 3); payload[0] = g_string_free(uris, FALSE); payload[1] = g_string_free(text, FALSE);
    if (!gtk_clipboard_set_with_data(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), targets, 2, clipboard_sync_provide, clipboard_sync_clear, payload)) {
        clipboard_cache_release(cache, NULL); g_strfreev(payload); cage_reply_error(pending->reply, "剪贴板文件写入失败。"); cage_pending_free(pending);
    } else {
        clipboard_revision++;
        ClipboardCopy *copy = g_hash_table_lookup(clipboard_copies, cache); if (copy) copy->pending = FALSE;
        if (*cache) clipboard_cache_command("publish", cache, cage_clipboard_cache_ignored, NULL);
        clipboard_sync_reply(pending, FALSE);
    }
}

void cage_clipboard_read(WebKitScriptMessageReply *reply, JSCContext *context) {
    gtk_clipboard_request_text(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), clipboard_received, cage_pending_reply(reply, context));
}

void cage_clipboard_read_content(WebKitScriptMessageReply *reply, JSCContext *context) {
    gtk_clipboard_request_uris(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), clipboard_file_uris, cage_pending_reply(reply, context));
}

void cage_clipboard_sync_read(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context) {
    PendingReply *pending = cage_pending_reply(reply, context);
    pending->sync = TRUE;
    pending->generation = cage_clipboard_generation;
    pending->revision = cage_clipboard_current_revision();
    pending->connection = g_strdup(cage_text_member(request, "connection_id"));
    gtk_clipboard_request_uris(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), clipboard_file_uris, pending);
}

void cage_clipboard_sync_release(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context) {
    const char *id = cage_text_member(request, "files");
    if (!g_uuid_string_is_valid(id)) cage_reply_error(reply, "剪贴板文件标识无效。");
    else {
        const char *args[] = {app.backend, "clipboard-files", "--json", "--connection", cage_text_member(request, "connection_id"), "release", id, NULL};
        cage_backend_arguments(args, 10, cage_backend_reply_finished, cage_pending_reply(reply, context));
    }
}

void cage_clipboard_sync_write(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context) {
    PendingReply *pending = cage_pending_reply(reply, context);
    pending->generation = cage_clipboard_generation;
    pending->revision = json_object_has_member(request, "revision") ? (guint64)json_object_get_int_member(request, "revision") : cage_clipboard_current_revision();
    if (pending->revision != cage_clipboard_current_revision()) clipboard_sync_reply(pending, TRUE);
    else if (*cage_text_member(request, "files")) {
        const char *id = cage_text_member(request, "files");
        if (!g_uuid_string_is_valid(id)) { cage_reply_error(reply, "剪贴板文件标识无效。"); cage_pending_free(pending); }
        else {
            const char *args[] = {app.backend, "clipboard-files", "--json", "--connection", cage_text_member(request, "connection_id"), "receive", id, NULL};
            cage_backend_arguments(args, 1800, clipboard_files_received, pending);
        }
    } else if (*cage_text_member(request, "png")) {
        gsize length = 0; guchar *bytes = g_base64_decode(cage_text_member(request, "png"), &length);
        GdkPixbufLoader *loader = gdk_pixbuf_loader_new_with_type("png", NULL);
        gboolean valid = loader && length <= 20 * 1024 * 1024 && gdk_pixbuf_loader_write(loader, bytes, length, NULL) && gdk_pixbuf_loader_close(loader, NULL);
        GdkPixbuf *image = valid ? gdk_pixbuf_loader_get_pixbuf(loader) : NULL;
        if (!image || (gint64)gdk_pixbuf_get_width(image) * gdk_pixbuf_get_height(image) > 40000000) { cage_reply_error(reply, "剪贴板图片格式或大小无效。"); cage_pending_free(pending); }
        else { gtk_clipboard_set_image(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), image); clipboard_revision++; clipboard_sync_reply(pending, FALSE); }
        if (loader) g_object_unref(loader);
        g_free(bytes);
    } else if (json_object_has_member(request, "text") && strlen(cage_text_member(request, "text")) <= MAX_MESSAGE) {
        gtk_clipboard_set_text(gtk_clipboard_get(GDK_SELECTION_CLIPBOARD), cage_text_member(request, "text"), -1);
        clipboard_revision++;
        clipboard_sync_reply(pending, FALSE);
    } else { cage_reply_error(reply, "剪贴板内容格式或大小无效。"); cage_pending_free(pending); }
}

void cage_clipboard_write(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context) {
    const char *text = cage_text_member(request, "text");
    GtkClipboard *clipboard = gtk_clipboard_get(GDK_SELECTION_CLIPBOARD);
    gtk_clipboard_set_text(clipboard, text, -1);
    gtk_clipboard_store(clipboard);
    cage_reply_json(reply, context, "true");
}

void cage_handle_choose_upload_files(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context) {
    if (app.picker_open) { cage_reply_error(reply, "请先完成当前文件窗口。"); return; }
    app.picker_open = TRUE;
    GtkWidget *dialog = gtk_file_chooser_dialog_new("选择本机文件", GTK_WINDOW(app.window), GTK_FILE_CHOOSER_ACTION_OPEN,
        "取消", GTK_RESPONSE_CANCEL, "选择", GTK_RESPONSE_ACCEPT, NULL);
    JsonNode *multiple = json_object_get_member(request, "multiple");
    gtk_file_chooser_set_select_multiple(GTK_FILE_CHOOSER(dialog), multiple && JSON_NODE_HOLDS_VALUE(multiple) && json_node_get_value_type(multiple) == G_TYPE_BOOLEAN && json_node_get_boolean(multiple));
    gtk_file_chooser_set_local_only(GTK_FILE_CHOOSER(dialog), TRUE);
    if (gtk_dialog_run(GTK_DIALOG(dialog)) == GTK_RESPONSE_ACCEPT) {
        GSList *list = gtk_file_chooser_get_filenames(GTK_FILE_CHOOSER(dialog));
        GPtrArray *paths = g_ptr_array_new_with_free_func(g_free);
        for (GSList *item = list; item; item = item->next) g_ptr_array_add(paths, item->data);
        g_slist_free(list);
        GError *error = NULL; char *json = remember_files(paths, &error);
        if (error) cage_reply_error(reply, error->message); else cage_reply_json(reply, context, json);
        g_free(json); g_clear_error(&error); g_ptr_array_unref(paths);
    } else cage_reply_json(reply, context, "{\"canceled\":true}");
    gtk_widget_destroy(dialog); app.picker_open = FALSE;
}

void cage_handle_upload_host_files(JsonObject *request, WebKitScriptMessageReply *reply, JSCContext *context) {
    const char *target = cage_text_member(request, "target"), *id = cage_text_member(request, "id"), *token = cage_text_member(request, "selection");
    FileSelection *selected = file_selections ? g_hash_table_lookup(file_selections, token) : NULL;
    if (!(strcmp(target, "terminal") == 0 ? g_regex_match_simple("^[a-f0-9]{16}$", id, 0, 0) : g_uuid_string_is_valid(id)) || (strcmp(target, "browser") && strcmp(target, "desktop") && strcmp(target, "terminal")))
        cage_reply_error(reply, "文件上传目标无效。");
    else if (!selected || selected->expires <= g_get_monotonic_time()) {
        if (file_selections) g_hash_table_remove(file_selections, token);
        cage_reply_error(reply, "文件选择已过期，请重新复制或选择文件。");
    } else {
        GPtrArray *paths = g_ptr_array_ref(selected->paths);
        g_hash_table_remove(file_selections, token);
        const char *connection = cage_text_member(request, "connection_id");
        const char **args = g_new0(const char *, paths->len + 8);
        args[0] = app.backend; args[1] = "upload-files"; args[2] = "--json"; args[3] = "--connection"; args[4] = *connection ? connection : "local"; args[5] = target; args[6] = id;
        for (guint i = 0; i < paths->len; i++) args[i + 7] = g_ptr_array_index(paths, i);
        cage_backend_arguments(args, 1800, cage_backend_reply_finished, cage_pending_reply(reply, context));
        g_free(args); g_ptr_array_unref(paths);
    }
}
