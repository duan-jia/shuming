#include "inference/remote_engine.h"
#include "agent/conversation_history.h"

#include <algorithm>
#include <cstdlib>
#include <vector>
#include <chrono>
#include <map>
#include "server/request_watchdog.h"

#include <spdlog/spdlog.h>
#include <nlohmann/json.hpp>
#include <httplib.h>

namespace fastllm {

RemoteEngine::RemoteEngine(const std::string& endpoint, const std::string& model,
                           const std::string& api_key, int context_window_tokens, bool supports_images)
    : endpoint_(endpoint), model_(model), api_key_(api_key),
      context_window_tokens_(context_window_tokens > 0 ? context_window_tokens : 8192), supports_images_(supports_images) {}

bool RemoteEngine::supports_files() const {
    const auto* provider = std::getenv("SHUMING_FILES_PROVIDER");
    const auto* key = std::getenv("DEEPSEEK_API_KEY");
    auto endpoint = endpoint_;
    if (!endpoint.empty() && endpoint.back() == '/') endpoint.pop_back();
    return provider && std::string(provider) == "deepseek" && key && *key && api_key_ == key
        && model_ == "deepseek-flash"
        && (endpoint == "https://api.deepseek.com" || endpoint == "https://api.deepseek.com/v1");
}

struct StreamCtx {
    std::function<void(const std::string&)> on_token;
    std::function<void(const std::string&)> on_reasoning;
    std::string full_text;
    std::string full_reasoning;
    std::string error;
    int prompt_tokens = 0;
    int completion_tokens = 0;
    std::string line_buf;
    std::map<int, ToolCall> tool_calls;
    std::string finish_reason;
    bool done = false;
    bool response_success = false;
};

static size_t estimate_text_tokens(const std::string& text) {
    size_t ascii_count = 0;
    size_t non_ascii_count = 0;

    for (size_t i = 0; i < text.size();) {
        unsigned char c = static_cast<unsigned char>(text[i]);
        if ((c & 0x80) == 0) {
            ++ascii_count;
            ++i;
            continue;
        }

        size_t codepoint_bytes = 1;
        if ((c & 0xE0) == 0xC0) codepoint_bytes = 2;
        else if ((c & 0xF0) == 0xE0) codepoint_bytes = 3;
        else if ((c & 0xF8) == 0xF0) codepoint_bytes = 4;
        i += std::min(codepoint_bytes, text.size() - i);
        ++non_ascii_count;
    }

    return (ascii_count + 3) / 4 + non_ascii_count * 2;
}

static size_t estimate_message_tokens(const ChatMessage& message) {
    return estimate_text_tokens(message.content + message.reasoning) + 4;
}

static size_t estimate_messages(const nlohmann::json& messages) {
    size_t tokens = 0;
    for (auto message : messages) {
        if (message.contains("content") && message["content"].is_array()) {
            for (const auto& part : message["content"]) {
                if (part.value("type", "") == "image_url") {
                    // Conservative image allowance; never tokenize Base64 as text.
                    // Actual provider usage is still charged after inference.
                    tokens += 4096;
                } else if (part.contains("text") && part["text"].is_string()) {
                    tokens += estimate_text_tokens(part["text"].get<std::string>());
                }
            }
            message.erase("content");
        }
        tokens += estimate_text_tokens(message.dump()) + 4;
    }
    return tokens;
}

static bool build_messages(const std::string& prompt, const InferParams& params,
                           int context_window_tokens, nlohmann::json& messages,
                           std::string& error) {
    size_t safe_context = static_cast<size_t>(context_window_tokens) * 9 / 10;
    // Keep history selection stable when the agent reduces the actual output
    // allowance after estimating the next turn's input cost.
    size_t output_reserve = static_cast<size_t>(std::max({0, params.max_tokens, params.context_output_reserve}));
    if (output_reserve >= safe_context) {
        error = "max_tokens exceeds the configured remote context window";
        return false;
    }

    size_t input_budget = safe_context - output_reserve;
    size_t required_tokens = estimate_message_tokens({"user", prompt});
    if (!params.system_prompt.empty()) {
        required_tokens += estimate_message_tokens({"system", params.system_prompt});
    }
    if (required_tokens > input_budget) {
        error = "System prompt and current message exceed the configured remote context window";
        return false;
    }

    if (!params.tool_messages.empty()) required_tokens += estimate_messages(params.tool_messages);
    if (!params.tools.empty()) required_tokens += estimate_text_tokens(params.tools.dump());
    if (required_tokens > input_budget) {
        error = "Tool conversation exceeds the configured remote context window";
        return false;
    }
    auto turns = conversation_turns(params.history);
    // Keep attachment turns at their original positions, even when older ordinary
    // turns must be trimmed. Never answer silently without the referenced paper.
    std::vector<bool> selected(turns.size());
    std::vector<size_t> costs;
    for (size_t i = 0; i < turns.size(); ++i) {
        auto serialized = nlohmann::json::array();
        for (const auto& message : turns[i]) {
            serialized.push_back(model_message(message));
            if (!message.document_prefix.empty() || !message.file_ids.empty()) selected[i] = true;
        }
        costs.push_back(estimate_messages(serialized));
        if (selected[i]) required_tokens += costs.back();
    }
    if (required_tokens > input_budget) {
        error = "PDF conversation exceeds the configured remote context window";
        return false;
    }
    for (size_t i = turns.size(); i > 0; --i) {
        if (selected[i - 1]) continue;
        if (required_tokens + costs[i - 1] > input_budget) break;
        selected[i - 1] = true;
        required_tokens += costs[i - 1];
    }

    messages = nlohmann::json::array();
    if (!params.system_prompt.empty()) {
        messages.push_back({
            {"role", "system"},
            {"content", params.system_prompt}
        });
    }
    for (size_t i = 0; i < turns.size(); ++i) {
        if (!selected[i]) continue;
        for (const auto& message : turns[i]) {
            auto serialized = model_message(message);
            if (message.role == "assistant" && !params.tools.empty())
                serialized["reasoning_content"] = message.reasoning;
            else serialized.erase("reasoning_content");
            messages.push_back(std::move(serialized));
        }
    }
    messages.push_back({{"role", "user"}, {"content", user_content(prompt, params.file_ids)}});
    for (const auto& message : params.tool_messages) messages.push_back(message);
    return true;
}

static bool parse_sse_line(const std::string& json_str, StreamCtx& ctx) {
    if (json_str == "[DONE]") { ctx.done = true; return true; }
    try {
        auto j = nlohmann::json::parse(json_str);
        if (j.contains("error")) {
            const auto& error = j["error"];
            if (error.is_object()) {
                ctx.error = error.value("message", error.dump());
            } else if (error.is_string()) {
                ctx.error = error.get<std::string>();
            } else {
                ctx.error = error.dump();
            }
            return true;
        }

        if (j.contains("choices") && j["choices"].is_array() && !j["choices"].empty()) {
            const auto& choices = j["choices"];
            if (choices[0].contains("finish_reason") && choices[0]["finish_reason"].is_string()) {
                ctx.finish_reason = choices[0]["finish_reason"].get<std::string>();
            }
            const auto delta = choices[0].value("delta", nlohmann::json::object());
            if (delta.contains("tool_calls")) {
                for (const auto& chunk : delta["tool_calls"]) {
                    const int index = chunk.at("index").get<int>();
                    if (index < 0 || index >= 16) throw std::runtime_error("Too many tool calls");
                    auto& call = ctx.tool_calls[index];
                    if (chunk.contains("id") && chunk["id"].is_string()) call.id += chunk["id"].get<std::string>();
                    if (chunk.contains("function")) {
                        const auto& function = chunk["function"];
                        if (function.contains("name") && function["name"].is_string()) call.name += function["name"].get<std::string>();
                        if (function.contains("arguments") && function["arguments"].is_string()) call.arguments += function["arguments"].get<std::string>();
                    }
                    if (call.id.size() > 256 || call.name.size() > 128 || call.arguments.size() > 65536) {
                        throw std::runtime_error("Tool call exceeds size limit");
                    }
                }
            }

            if (delta.contains("content") && !delta["content"].is_null()) {
                auto content = delta["content"].get<std::string>();
                if (!content.empty()) {
                    ctx.full_text += content;
                    if (ctx.on_token) ctx.on_token(content);
                }
            }

            if (delta.contains("reasoning_content") &&
                !delta["reasoning_content"].is_null()) {
                auto reasoning = delta["reasoning_content"].get<std::string>();
                if (!reasoning.empty()) {
                    ctx.full_reasoning += reasoning;
                    if (ctx.on_reasoning) ctx.on_reasoning(reasoning);
                }
            }
        }

        if (j.contains("usage") && !j["usage"].is_null()) {
            auto& usage = j["usage"];
            if (usage.contains("prompt_tokens"))
                ctx.prompt_tokens = usage["prompt_tokens"].get<int>();
            if (usage.contains("completion_tokens"))
                ctx.completion_tokens = usage["completion_tokens"].get<int>();
            if (ctx.prompt_tokens < 0 || ctx.completion_tokens < 0 || ctx.prompt_tokens > 10000000 || ctx.completion_tokens > 10000000) {
                ctx.prompt_tokens = ctx.completion_tokens = 0;
                throw std::runtime_error("Invalid model usage");
            }
        }
    } catch (const std::exception& e) {
        ctx.error = "Invalid model stream";
        spdlog::debug("RemoteEngine SSE parse: {}", e.what());
    }
    return true;
}

static bool content_cb(const char* data, size_t len, uint64_t, uint64_t,
                       StreamCtx& ctx) {
    for (size_t i = 0; i < len; ++i) {
        if (ctx.line_buf.size() > 1024 * 1024) { ctx.error = "Model stream line exceeds size limit"; return false; }
        char c = data[i];
        ctx.line_buf += c;
        if (c != '\n') continue;

        std::string line = ctx.line_buf;
        ctx.line_buf.clear();

        while (!line.empty() && (line.back() == '\r' || line.back() == '\n'))
            line.pop_back();
        if (line.empty()) continue;
        if (line.rfind("data: ", 0) == 0) {
            parse_sse_line(line.substr(6), ctx);
        } else if (line.front() == '{') {
            parse_sse_line(line, ctx);
        }
    }
    if (ctx.full_text.size() + ctx.full_reasoning.size() > 2 * 1024 * 1024) ctx.error = "Model output exceeds size limit";
    return ctx.error.empty();
}

static void flush_line_buf(StreamCtx& ctx) {
    while (!ctx.line_buf.empty() &&
           (ctx.line_buf.back() == '\r' || ctx.line_buf.back() == '\n')) {
        ctx.line_buf.pop_back();
    }
    if (ctx.line_buf.empty()) return;
    if (ctx.line_buf.rfind("data: ", 0) == 0) {
        parse_sse_line(ctx.line_buf.substr(6), ctx);
    } else if (ctx.line_buf.front() == '{') {
        parse_sse_line(ctx.line_buf, ctx);
    }
    ctx.line_buf.clear();
}

int RemoteEngine::estimate_input_tokens(const std::string& prompt, const InferParams& params) {
    nlohmann::json messages;
    std::string error;
    if (!build_messages(prompt, params, context_window_tokens_, messages, error)) return context_window_tokens_;
    return static_cast<int>(estimate_messages(messages) + estimate_text_tokens(params.tools.dump()) + 16);
}

void RemoteEngine::stream_complete(
    const std::string& prompt,
    const InferParams& params,
    std::function<void(const std::string&)> on_token,
    std::function<void(const std::string&)> on_reasoning,
    std::function<void(const InferResult&)> on_done) {

    const bool has_files = !params.file_ids.empty() || std::any_of(params.history.begin(), params.history.end(),
        [](const auto& item) { return !item.file_ids.empty(); });
    if (has_files && !supports_files()) {
        InferResult result;
        result.error = "Files API unavailable for this model";
        if (on_done) on_done(result);
        return;
    }
    StreamCtx ctx;
    ctx.on_token = std::move(on_token);
    ctx.on_reasoning = std::move(on_reasoning);

    nlohmann::json body;
    body["model"] = model_;
    body["stream"] = true;
    body["stream_options"] = {{"include_usage", true}};
    if (!params.tools.empty()) body["tools"] = params.tools;
    if (params.max_tokens > 0) body["max_tokens"] = params.max_tokens;
    body["temperature"] = params.temperature;
    body["top_p"] = params.top_p;
    std::string build_error;
    if (!build_messages(prompt, params, context_window_tokens_, body["messages"], build_error)) {
        if (on_done) {
            InferResult result;
            result.error = std::move(build_error);
            on_done(result);
        }
        return;
    }

    std::string body_str = body.dump();
    // Keep ephemeral provider handles out of persistent traces.
    if (has_files) {
        for (auto& message : body["messages"]) {
            if (!message["content"].is_array()) continue;
            for (auto& part : message["content"])
                if (part.value("type", "") == "file") part["file_id"] = "[redacted]";
        }
    }
    if (params.record_event && !params.record_event({{"type", "model_request"}, {"data", body}})) {
        InferResult result;
        result.error = "Cannot persist model request";
        result.stop_reason = "persistence_error";
        if (on_done) on_done(result);
        return;
    }

    std::string host_url = endpoint_;
    if (!host_url.empty() && host_url.back() == '/') host_url.pop_back();

    bool use_https = (host_url.rfind("https://", 0) == 0);
    std::string host;
    if (use_https) {
        host = host_url.substr(8);
    } else {
        host = host_url.substr(7);
    }

    std::string path = "/chat/completions";
    size_t slash_pos = host.find('/');
    if (slash_pos != std::string::npos) {
        path = host.substr(slash_pos) + path;
        host = host.substr(0, slash_pos);
    }

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(params.timeout_seconds);
    auto stopped = [&] { return (params.should_stop && params.should_stop()) || std::chrono::steady_clock::now() >= deadline; };
    for (int attempt = 1; attempt <= 2; ++attempt) {
        ctx.full_text.clear();
        ctx.full_reasoning.clear();
        ctx.error.clear();
        ctx.prompt_tokens = 0;
        ctx.completion_tokens = 0;
        ctx.line_buf.clear();
        ctx.tool_calls.clear();
        ctx.finish_reason.clear();
        ctx.done = false;
        ctx.response_success = false;
        if (stopped()) { ctx.error = "Request cancelled or timed out"; break; }

        httplib::Request req;
        req.method = "POST";
        req.path = path;
        req.headers = {
            {"Authorization", "Bearer " + api_key_},
            {"Content-Type", "application/json"},
            {"Accept", "text/event-stream"},
            {"Accept-Encoding", "identity"}
        };
        req.body = body_str;
        req.content_receiver = [&ctx](const char* data, size_t len,
                                      uint64_t off, uint64_t total) -> bool {
            return content_cb(data, len, off, total, ctx);
        };

        httplib::Client client((use_https ? "https://" : "http://") + host);
        client.enable_server_certificate_verification(true);
        client.set_ca_cert_path("/etc/ssl/certs/ca-certificates.crt");
        client.set_read_timeout(std::min(params.timeout_seconds, 300), 0);
        client.set_connection_timeout(std::min(params.timeout_seconds, 10), 0);
        client.set_write_timeout(std::min(params.timeout_seconds, 10), 0);
        httplib::Result res;
        {
            RequestWatchdog watchdog(stopped, [&client] { client.stop(); });
            res = client.send(req);
        }

        bool retryable = false;
        if (!res) {
            ctx.error = "Remote model connection failed: " + httplib::to_string(res.error());
            retryable = true;
        } else {
            ctx.response_success = res->status >= 200 && res->status < 300;
            flush_line_buf(ctx);
            if (res->status < 200 || res->status >= 300) {
                if (ctx.error.empty()) {
                    ctx.error = "Remote model returned HTTP " + std::to_string(res->status);
                }
                retryable = res->status == 429 || res->status >= 500;
            } else if (ctx.error.empty() && ctx.full_text.empty() &&
                       ctx.full_reasoning.empty() && ctx.prompt_tokens == 0 &&
                       ctx.completion_tokens == 0 && ctx.tool_calls.empty()) {
                ctx.error = "Remote model returned an empty response";
                retryable = true;
            }
        }

        if (stopped()) { ctx.error = "Request cancelled or timed out"; break; }
        if (ctx.error.empty() && !ctx.done && ctx.finish_reason.empty()) ctx.error = "Model stream ended unexpectedly";
        if (ctx.error.empty() && ctx.finish_reason == "tool_calls" && ctx.tool_calls.empty()) ctx.error = "Model returned incomplete tool calls";
        if (ctx.error.empty()) break;
        if (attempt == 1 && retryable && ctx.full_text.empty() && ctx.full_reasoning.empty() && ctx.tool_calls.empty()) {
            spdlog::warn("RemoteEngine attempt {} failed: {}; retrying once", attempt, ctx.error);
            continue;
        }
        spdlog::error("RemoteEngine failed after {} attempt(s): {}", attempt, ctx.error);
        break;
    }

    if (on_done) {
        InferResult result;
        result.text = std::move(ctx.full_text);
        result.reasoning = std::move(ctx.full_reasoning);
        result.error = std::move(ctx.error);
        result.prompt_tokens = ctx.prompt_tokens;
        result.completion_tokens = ctx.completion_tokens;
        result.finish_reason = ctx.finish_reason;
        for (const auto& entry : ctx.tool_calls) result.tool_calls.push_back(entry.second);
        if (result.prompt_tokens == 0 && (ctx.response_success || !result.text.empty() || !result.reasoning.empty() || !result.tool_calls.empty())) {
            result.prompt_tokens = estimate_input_tokens(prompt, params);
            result.usage_estimated = true;
        }
        if (result.completion_tokens == 0) {
            if (!result.text.empty() || !result.reasoning.empty() || !result.tool_calls.empty()) result.usage_estimated = true;
            result.completion_tokens = static_cast<int>(estimate_text_tokens(result.text + result.reasoning));
            for (const auto& call : result.tool_calls) result.completion_tokens += static_cast<int>(estimate_text_tokens(call.arguments + call.name));
        }
        on_done(result);
    }
}

}
