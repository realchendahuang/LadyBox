#include "cage-desktop.h"

const char *cage_text_member(JsonObject *object, const char *name) {
    JsonNode *node = object ? json_object_get_member(object, name) : NULL;
    return node && JSON_NODE_HOLDS_VALUE(node) && json_node_get_value_type(node) == G_TYPE_STRING
        ? json_node_get_string(node) : "";
}

char *cage_json_text(JsonNode *node) {
    JsonGenerator *generator = json_generator_new();
    json_generator_set_root(generator, node);
    char *text = json_generator_to_data(generator, NULL);
    g_object_unref(generator);
    return text;
}

char *cage_quote(const char *value) {
    JsonNode *node = json_node_new(JSON_NODE_VALUE);
    json_node_set_string(node, value);
    char *result = cage_json_text(node);
    json_node_free(node);
    return result;
}

void cage_reply_json(WebKitScriptMessageReply *reply, JSCContext *context, const char *json) {
    JSCValue *value = jsc_value_new_from_json(context, json);
    webkit_script_message_reply_return_value(reply, value);
    g_object_unref(value);
}

void cage_reply_string(WebKitScriptMessageReply *reply, JSCContext *context, const char *text) {
    JSCValue *value = jsc_value_new_string(context, text);
    webkit_script_message_reply_return_value(reply, value);
    g_object_unref(value);
}

void cage_reply_error(WebKitScriptMessageReply *reply, const char *message) {
    webkit_script_message_reply_return_error_message(reply, message);
}

PendingReply *cage_pending_reply(WebKitScriptMessageReply *reply, JSCContext *context) {
    PendingReply *pending = g_new0(PendingReply, 1);
    pending->reply = webkit_script_message_reply_ref(reply);
    pending->context = g_object_ref(context);
    return pending;
}

void cage_pending_free(PendingReply *pending) {
    if (pending->clipboard_paths) {
        cage_clipboard_remove_reader(pending->clipboard_paths);
        g_ptr_array_unref(pending->clipboard_paths);
    }
    webkit_script_message_reply_unref(pending->reply);
    g_object_unref(pending->context);
    g_free(pending->connection);
    g_free(pending);
}
