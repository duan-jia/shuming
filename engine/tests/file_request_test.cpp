#include "inference/remote_engine.h"

#include "agent/paper_context.h"
#include <cassert>
#include <cstdlib>

using namespace fastllm;

int main() {
    setenv("SHUMING_FILES_PROVIDER", "deepseek", 1);
    setenv("DEEPSEEK_API_KEY", "fixture", 1);
    RemoteEngine engine("https://api.deepseek.com/v1/", "deepseek-flash", "fixture");
    RemoteEngine other("https://api.deepseek.com.invalid/v1", "deepseek-flash", "fixture");
    RemoteEngine wrong_key("https://api.deepseek.com/v1", "deepseek-flash", "other");
    RemoteEngine wrong_model("https://api.deepseek.com/v1", "other", "fixture");
    assert(!wrong_model.supports_files());
    assert(engine.supports_files() && !other.supports_files() && !wrong_key.supports_files());
    setenv("SHUMING_OCR_PROVIDER", "deepseek", 1);
    assert(paper_mode(engine) == "files" && paper_mode(wrong_model) == "ocr");
    assert(PaperContext::schema()["properties"].size() == 1);
    assert(PaperContext::document_id({{"doc_id", 61}, {"representation", "pages"}, {"start_page", 10}}) == 61);
    using Json = nlohmann::json;
    const auto legacy = Json{{"doc_id", 24}, {"representation", "text"}, {"start_page", 1},
                             {"offset", 0}, {"page_count", 1}}.dump();
    ChatMessage calls{"assistant", "", ""};
    calls.tool_calls = Json::array({
        {{"id", "read"}, {"function", {{"name", "fetch_knowledge"}, {"arguments", legacy}}}},
        {{"id", "other"}, {"function", {{"name", "search_knowledge"}, {"arguments", legacy}}}}
    });
    ChatMessage excerpt{"tool", Json{{"representation", "text"}, {"start_page", 1}, {"end_page", 1},
                                      {"next_offset", 4000}, {"content", "Hopper evidence"}}.dump(), ""};
    excerpt.tool_call_id = "read";
    auto other_result = excerpt;
    other_result.tool_call_id = "other";
    std::vector<ChatMessage> history{calls, excerpt, other_result};
    PaperContext::normalize_history(history);
    assert(history[0].tool_calls[0]["function"]["arguments"] == R"({"doc_id":24})");
    assert(history[0].tool_calls[0]["id"] == "read" && history[1].tool_call_id == "read");
    assert(history[0].tool_calls[1] == calls.tool_calls[1] && history[2].content == excerpt.content);
    const auto cleaned = Json::parse(history[1].content);
    assert(cleaned.at("content") == "Hopper evidence" && !cleaned.contains("next_offset"));
    assert(cleaned.at("historical_excerpt_pages") == Json::array({1, 1}));
    assert(calls.tool_calls[0]["function"]["arguments"] == legacy);
    history[1].content = R"({"error":"original failure"})";
    PaperContext::normalize_history(history);
    assert(history[1].content == R"({"error":"original failure"})");
    PaperContext papers;
    InferParams request;
    std::string question = "Explain";
    nlohmann::json ref;
    int loads = 0;
    auto load = [&]() {
        ++loads;
        return nlohmann::json{{"source_sha256", "digest"}, {"extractor_version", "test"},
            {"filename", "test.pdf"}, {"file_id", "file-private"}};
    };
    auto result = papers.fetch(61, "files", load, request, question, ref);
    assert(request.file_ids.size() == 1 && question == "Explain");
    assert(!result.contains("file_id") && !ref.contains("file_id"));
    auto stored = message_from_record({{"role", "tool"}, {"paper_ref", ref}, {"content", result.dump()}}, "req");
    assert(stored.attachments[0]["doc_id"] == 61 && !model_message(stored).contains("paper_ref"));
    nlohmann::json repeated;
    auto again = papers.fetch(61, "files", load, request, question, repeated);
    assert(result.at("status") == "loaded" && again.at("status") == "already_loaded");
    assert(result.at("instruction").get<std::string>().find("Do not fetch") != std::string::npos);
    assert(loads == 1 && repeated.is_null() && request.file_ids.size() == 1);
    PaperContext ocr;
    InferParams text_request;
    std::string markdown(30000, 'x');
    markdown += "last page";
    auto text_result = ocr.fetch(62, "ocr", [&]() {
        auto doc = load();
        doc.erase("file_id");
        doc["content"] = markdown;
        return doc;
    }, text_request, question, repeated);
    assert(question.find(markdown) != std::string::npos && text_request.file_ids.empty());
    assert(!text_result.contains("content") && repeated["attachment_mode"] == "ocr");

    InferParams params;
    params.file_ids = {"file-first", "file-second"};
    params.tool_messages.push_back({{"role", "tool"}, {"content", "result"}, {"tool_call_id", "t"}});
    nlohmann::json event;
    params.record_event = [&](const auto& value) {
        event = value;
        return false; // Stop before any network I/O.
    };
    other.stream_complete("question", params, nullptr);
    assert(event.is_null());
    engine.stream_complete("question", params, nullptr);
    const auto& messages = event.at("data").at("messages");
    assert(messages.size() == 2 && messages[1]["role"] == "tool");
    const auto& content = messages[0]["content"];
    assert(content.size() == 3 && content[2]["text"] == "question");
    assert(content[1]["type"] == "file" && content[0]["type"] == "file");
    assert(event.dump().find("file-first") == std::string::npos);
    params.file_ids.clear();
    engine.stream_complete("plain", params, nullptr);
    assert(event.at("data").at("messages")[0]["content"] == "plain");
    params.tool_messages.clear();
    ChatMessage first = message_from_record({{"role", "user"}, {"content", "first question"},
        {"attachments", {{{"doc_id", 42}, {"attachment_mode", "files"}}}}});
    assert(first.attachments[0]["doc_id"] == 42);
    first.file_ids = {"file-test"};
    const auto wire = model_message(first);
    assert(wire["content"][0]["file_id"] == "file-test");
    assert(wire["content"][1]["text"] == "first question");
    assert(!wire.contains("attachments"));
    params.history = {first, {"assistant", "answer", ""}};
    event = nullptr;
    other.stream_complete("follow-up", params, nullptr);
    assert(event.is_null());
    engine.stream_complete("follow-up", params, nullptr);
    auto follow = event.at("data").at("messages");
    assert(follow.size() == 3 && follow[0]["content"][0]["file_id"] == "[redacted]");
    assert(follow[2]["content"] == "follow-up");
    assert(event.dump().find("file-test") == std::string::npos);

    auto& original = params.history.front();
    original.file_ids.clear();
    original.document_prefix = document_prefix(nlohmann::json::array({{{"content", "PDF evidence"}}}));
    assert(message_to_record(original)["content"] == "first question");
    engine.stream_complete("follow-up", params, nullptr);
    follow = event.at("data").at("messages");
    const auto prompt = follow[0]["content"].get<std::string>();
    assert(prompt == original.document_prefix + "first question");
    assert(follow[2]["content"] == "follow-up");
    // A large ordinary round can be dropped without losing the original paper.
    params.history.push_back({"user", std::string(50000, 'x'), ""});
    params.history.push_back({"assistant", "other answer", ""});
    engine.stream_complete("follow-up", params, nullptr);
    assert(event.at("data").at("messages") == follow);
    params.history[0].document_prefix = std::string(50000, 'x');
    event = nullptr;
    InferResult failure;
    engine.stream_complete("follow-up", params, nullptr, nullptr, [&](const auto& r) { failure = r; });
    assert(event.is_null() && failure.error.find("PDF conversation") != std::string::npos);
}
