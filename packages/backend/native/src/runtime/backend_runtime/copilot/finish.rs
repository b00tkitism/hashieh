use std::cell::Cell;

use llm_adapter::{
  backend::{
    BackendError, BackendHttpClient, HttpRawRequest, HttpRawResponse, HttpRequest, HttpResponse, HttpUploadRequest,
  },
  core::CoreMessage,
  stream::{SseFrame, SseFrameDecoder},
};
use llm_runtime::{
  CompiledPlan, CompiledPlanError, RoundOutcome, RuntimeRouteEvent, ToolLoopEvent, dispatch_compiled_round,
};
use serde_json::Value;

/// Version of the finish reasons in copilot streams. Since version 1 a `done`
/// event names a reason only if the provider gave one.
#[napi_derive::napi]
#[cfg_attr(test, allow(dead_code))]
pub const COPILOT_FINISH_REASON_VERSION: u32 = 1;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Ending {
  /// The body ended before the provider said why. A lost connection or a proxy
  /// that gave up looks like this.
  #[default]
  Missing,
  Reported,
  Failed,
  Blocked,
}

/// Watches how each streamed response ends. The parsers of `llm_adapter` report
/// `stop` for every body that ends without a reason, ignore the `error` event of
/// the OpenAI Responses API and drop the block reason of a Gemini prompt.
struct FinishWatcher<C> {
  client: C,
  ending: Cell<Ending>,
}

/// Runs one round and names a finish reason only if the provider gave one.
pub(super) fn dispatch_round(
  client: impl BackendHttpClient,
  plan: &mut CompiledPlan,
  messages: &[CoreMessage],
  should_abort: impl FnMut() -> bool,
  emit_event: impl FnMut(&ToolLoopEvent) -> Result<(), BackendError>,
  emit_route: impl FnMut(RuntimeRouteEvent),
) -> Result<RoundOutcome, CompiledPlanError> {
  let client = FinishWatcher {
    client,
    ending: Cell::default(),
  };
  let mut outcome = dispatch_compiled_round(&client, plan, messages, should_abort, emit_event, emit_route)?;
  if let Some(done) = &mut outcome.final_done {
    client.correct(done);
  }
  Ok(outcome)
}

impl<C> FinishWatcher<C> {
  /// Replaces a reason that the last response did not give.
  fn correct(&self, done: &mut ToolLoopEvent) {
    if let ToolLoopEvent::Done { finish_reason, .. } = done {
      match self.ending.get() {
        Ending::Reported => {}
        Ending::Blocked => *finish_reason = Some("content_filter".to_string()),
        Ending::Missing | Ending::Failed => *finish_reason = None,
      }
    }
  }

  fn watch(&self, frames: Vec<SseFrame>) {
    for frame in frames {
      match frame_ending(&frame) {
        Ending::Missing => {}
        // A failure stands, whatever follows it.
        Ending::Reported if self.ending.get() != Ending::Missing => {}
        ending => self.ending.set(ending),
      }
    }
  }
}

impl<C: BackendHttpClient> BackendHttpClient for FinishWatcher<C> {
  fn execute(&self, request: HttpRawRequest) -> Result<HttpRawResponse, BackendError> {
    self.client.execute(request)
  }

  fn post_json(&self, request: HttpRequest) -> Result<HttpResponse, BackendError> {
    self.client.post_json(request)
  }

  fn put_bytes(&self, request: HttpUploadRequest) -> Result<(), BackendError> {
    self.client.put_bytes(request)
  }

  fn post_sse(
    &self,
    request: HttpRequest,
    on_chunk: &mut dyn FnMut(&str) -> Result<(), BackendError>,
  ) -> Result<(), BackendError> {
    self.ending.set(Ending::Missing);
    let mut decoder = SseFrameDecoder::default();
    self.client.post_sse(request, &mut |chunk| {
      self.watch(decoder.push_chunk(chunk));
      on_chunk(chunk)
    })?;
    self.watch(decoder.finish());
    Ok(())
  }
}

/// Reads one frame of any supported protocol. Their fields do not overlap.
fn frame_ending(frame: &SseFrame) -> Ending {
  let Ok(data) = serde_json::from_str::<Value>(&frame.data) else {
    return Ending::Missing;
  };
  let event = frame.event.as_deref().or_else(|| data["type"].as_str());
  let given = |reason: &Value| reason.as_str().is_some_and(|reason| !reason.is_empty());
  match event {
    Some("error") => return Ending::Failed,
    // OpenAI Responses
    Some("response.completed" | "response.incomplete" | "response.failed") => return Ending::Reported,
    _ => {}
  }
  if given(&data["promptFeedback"]["blockReason"]) {
    return Ending::Blocked;
  }
  let gemini = &data["candidates"][0]["finishReason"];
  let reported = data["choices"]
    .as_array()
    .is_some_and(|choices| choices.iter().any(|choice| given(&choice["finish_reason"])))
    // Anthropic Messages
    || given(&data["delta"]["stop_reason"])
    || given(gemini) && gemini != "FINISH_REASON_UNSPECIFIED";
  if reported { Ending::Reported } else { Ending::Missing }
}

#[cfg(test)]
mod tests {
  use std::{cell::RefCell, collections::BTreeMap};

  use llm_adapter::{
    backend::{BackendConfig, BackendRequestLayer, ChatProtocol},
    core::{CoreContent, CoreRequest, CoreRole},
    router::{ExecutablePreparedRoute, ExecutableProtocol, ExecutableRequest},
    target::EgressPolicy,
  };
  use llm_runtime::CompiledRoute;

  use super::*;

  const LOST: &str = ": lost";

  /// Answers in two chunks that split a frame. A body marked `LOST` then fails.
  struct Provider(RefCell<Vec<String>>);

  impl BackendHttpClient for Provider {
    fn post_json(&self, _request: HttpRequest) -> Result<HttpResponse, BackendError> {
      unreachable!("a stream must not use a plain request")
    }

    fn post_sse(
      &self,
      _request: HttpRequest,
      on_chunk: &mut dyn FnMut(&str) -> Result<(), BackendError>,
    ) -> Result<(), BackendError> {
      let body = self.0.borrow_mut().remove(0);
      let (first, second) = body.split_at(body.len() / 2);
      on_chunk(first)?;
      on_chunk(second)?;
      if body.ends_with(LOST) {
        return Err(BackendError::Transport {
          message: "synthetic".into(),
          context: None,
        });
      }
      Ok(())
    }
  }

  /// Sends one route per body and returns the text and the finish reason.
  fn answer(protocol: ChatProtocol, layer: BackendRequestLayer, bodies: Vec<String>) -> (String, Option<String>) {
    let messages = vec![CoreMessage {
      role: CoreRole::User,
      content: vec![CoreContent::Text { text: "note".into() }],
    }];
    let routes = (0..bodies.len())
      .map(|index| {
        let route = ExecutablePreparedRoute::new(
          ExecutableProtocol::Chat(protocol),
          "m".into(),
          BackendConfig {
            base_url: "https://provider.example/v1".into(),
            auth_token: "synthetic".into(),
            request_layer: Some(layer),
            headers: BTreeMap::new(),
            no_streaming: false,
            timeout_ms: None,
            egress_policy: EgressPolicy::PublicOnly,
          },
          ExecutableRequest::Chat(CoreRequest {
            model: "m".into(),
            messages: messages.clone(),
            stream: true,
            max_tokens: None,
            temperature: None,
            tools: Vec::new(),
            tool_choice: None,
            include: None,
            reasoning: None,
            response_schema: None,
          }),
        );
        CompiledRoute::new(index.to_string(), route.unwrap())
      })
      .collect();
    let mut text = String::new();
    let outcome = dispatch_round(
      Provider(RefCell::new(bodies)),
      &mut CompiledPlan::new(routes).unwrap(),
      &messages,
      || false,
      |event| {
        if let ToolLoopEvent::TextDelta { text: delta } = event {
          text.push_str(delta);
        }
        Ok(())
      },
      |_| {},
    )
    .unwrap();
    let Some(ToolLoopEvent::Done { finish_reason, .. }) = outcome.final_done else {
      panic!("a round without tool calls must end with done");
    };
    (text, finish_reason)
  }

  /// Every body starts with the same text, so only its end can tell a whole
  /// answer from half of one.
  fn check(protocol: ChatProtocol, layer: BackendRequestLayer, half: &str, ends: &[(&str, Option<&str>)]) {
    for (end, reason) in ends {
      assert_eq!(
        answer(protocol, layer, vec![format!("{half}{end}")]),
        ("Half an".to_string(), reason.map(str::to_string)),
        "{end}"
      );
    }
  }

  #[test]
  fn openai_responses_name_a_reason_only_if_the_provider_did() {
    check(
      ChatProtocol::OpenaiResponses,
      BackendRequestLayer::Responses,
      "event: response.output_text.delta\ndata: {\"delta\":\"Half an\"}\n\n",
      &[
        (
          "event: response.completed\ndata: {\"response\":{\"status\":\"completed\"}}\n\n",
          Some("stop"),
        ),
        // The last frame may lack its empty line.
        ("data: {\"type\":\"response.completed\",\"response\":{}}", Some("stop")),
        (
          "data: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n",
          Some("length"),
        ),
        (
          "event: error\ndata: {\"type\":\"error\",\"code\":\"server_error\"}\n\n",
          None,
        ),
        ("data: {\"type\":\"error\",\"code\":\"server_error\"}\n\n", None),
        (
          "data: {\"type\":\"error\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{}}\n\n",
          None,
        ),
        ("data: [DONE]\n\n", None),
        ("", None),
      ],
    );
  }

  #[test]
  fn chat_completions_name_a_reason_only_if_the_provider_did() {
    check(
      ChatProtocol::OpenaiChatCompletions,
      BackendRequestLayer::ChatCompletions,
      "data: {\"choices\":[{\"delta\":{\"content\":\"Half an\"},\"finish_reason\":null}]}\n\n",
      &[
        (
          "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
          Some("stop"),
        ),
        (
          "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n",
          Some("length"),
        ),
        // Some proxies always close with this marker, even if they lost the model.
        ("data: [DONE]\n\n", None),
        ("", None),
      ],
    );
  }

  #[test]
  fn anthropic_names_a_reason_only_if_the_provider_did() {
    check(
      ChatProtocol::AnthropicMessages,
      BackendRequestLayer::Anthropic,
      "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Half an\"}}\n\n",
      &[
        (
          "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"}}\n\nevent: message_stop\ndata: {}\n\n",
          Some("stop"),
        ),
        (
          "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"max_tokens\"}}\n\nevent: message_stop\ndata: {}\n\n",
          Some("length"),
        ),
        ("event: message_stop\ndata: {}\n\n", None),
        ("", None),
      ],
    );
  }

  #[test]
  fn gemini_names_a_reason_only_if_the_provider_did() {
    check(
      ChatProtocol::GeminiGenerateContent,
      BackendRequestLayer::GeminiApi,
      "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Half an\"}]}}]}\n\n",
      &[
        ("data: {\"candidates\":[{\"finishReason\":\"STOP\"}]}\n\n", Some("stop")),
        (
          "data: {\"candidates\":[{\"finishReason\":\"MAX_TOKENS\"}]}\n\n",
          Some("length"),
        ),
        (
          "data: {\"candidates\":[{\"finishReason\":\"FINISH_REASON_UNSPECIFIED\"}]}\n\n",
          None,
        ),
        ("", None),
      ],
    );
  }

  #[test]
  fn a_blocked_gemini_prompt_is_filtered_and_each_response_is_judged_alone() {
    let blocked = "data: {\"promptFeedback\":{\"blockReason\":\"PROHIBITED_CONTENT\"}}\n\n";
    let whole =
      "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"whole\"}]},\"finishReason\":\"STOP\"}]}\n\n";
    let gemini = |bodies| {
      answer(
        ChatProtocol::GeminiGenerateContent,
        BackendRequestLayer::GeminiApi,
        bodies,
      )
    };
    assert_eq!(
      gemini(vec![blocked.to_string()]),
      (String::new(), Some("content_filter".to_string()))
    );
    assert_eq!(
      gemini(vec![format!("{blocked}{LOST}"), whole.to_string()]),
      ("whole".to_string(), Some("stop".to_string()))
    );
  }
}
