mod config;
mod store;

use crate::config::Config;
use store::{Store, open};

fn main() {
    let cfg = Config::load();
    let mut store = open(&cfg);
    store.put("k", "v");
    println!("{}", render(&store));
}

fn render(store: &Store) -> String {
    format!("{} keys", store.len())
}
